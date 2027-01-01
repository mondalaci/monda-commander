# Monda Commander

A modern orthodox (dual-pane) file manager with a VSCode-inspired UI.
Electron + electron-vite + Vue 3 + TypeScript + Tailwind v4.
Integrated terminal via xterm.js + node-pty. Linux is the primary target.

The rules are here; the full reasoning is one link away, in
[`docs/design.md`](docs/design.md), and is worth reading before undoing anything
that looks arbitrary. Keys are in [`docs/keybindings.md`](docs/keybindings.md);
dev-mode verification (on request only — see below) is in
[`docs/verifying.md`](docs/verifying.md). Windows and macOS builds are made in CI,
and what those platforms can and cannot do yet is in
[`docs/platforms.md`](docs/platforms.md).

## Commands

```bash
npm run dev          # dev server + Electron with HMR
npm run dev:sandboxed # same, but keeps the renderer sandbox (needs setuid chrome-sandbox)
npm run build        # typecheck, then build main/preload/renderer into out/
npm start            # preview the production build
npm run typecheck    # tsc (main/preload) + vue-tsc (renderer)
npm run testdir      # generate ./test-tree, the fixture tree of every feature
npm test             # node:test over the app's pure readers, on that tree
npm run dist:linux   # electron-builder AppImage + deb  (not yet verified end-to-end)
npm run dist:mac     # the same on a Mac: a dmg — signed and notarized when the
                     # signing env is set (CSC_LINK + the three APPLE_* vars),
                     # ad-hoc signed otherwise
npm run dist:win     # the same on Windows: the installer plus its unpacked tree
```

There is no linter configured yet. `npm test` is the test runner — `node:test`
against the electron-free main-process readers, with the generated fixture tree
as its input (see [`docs/verifying.md`](docs/verifying.md), "The fixture tree").

**Do not visually or interactively test changes unless explicitly asked.** The
user does the visual and interaction testing by default; launching, restarting or
driving the dev app (xdotool, screenshots, CDP) is slow and disruptive. The steps
for when it is wanted are in [`docs/verifying.md`](docs/verifying.md).

## Architecture

```
src/main/index.ts        window lifecycle, single-instance lock
src/main/windowState.ts  remembered window size/position/maximized flag
src/main/ipc/fs.ts       IPC: fs:home, fs:list, fs:stat-entries, fs:dir-size,
                         fs:dir-size-cancel, fs:read, fs:write, fs:read-image,
                         fs:image-size, fs:open, fs:open-external, fs:reveal,
                         fs:hide-add, fs:hide-remove, fs:mkdir, fs:extract,
                         fs:compress, fs:cross-copy, fs:cross-move, fs:relink
src/main/crossTransfer.ts  a copy between two targets, run by the app: each end as
                         a TransferEndpoint (this machine's fs, or the relay's
                         chunk ops), measure, tree copy/move, collisions, stop,
                         and the extraction of a packed tree
src/main/localPack.ts    the local half of a copy *into* a host: plan the tree
                         against the destination manifest (asking every collision
                         up front), then tar it and send it as one stream
src/main/tar.ts          the tar reader a packed stream is consumed with: GNU
                         headers, L/K long names, no PAX
src/main/imageSize.ts    header-only image dimensions (PNG/JPEG+EXIF/GIF/BMP/ICO/WebP/SVG)
src/main/entry.ts        the one directory-entry reader: lstat, a symlink followed for
                         kind/size/mode/times/links, owner/group; used by a listing
                         and by find
src/main/find.ts         the local host-side Find file walk: name/content, batched
                         hits, cancellation, the shared limit
src/main/identity.ts     an entry's owner and group: uid/gid -> names from
                         /etc/passwd and /etc/group, read once and kept (the
                         number itself where nothing names the id); nothing on
                         Windows, where a stat has no owner
src/main/platform.ts     the platform facts: which OS this is, the read-only open
                        flags (`O_NONBLOCK` is Linux/macOS only), and whether a
                        build carries the relay
src/main/shellState.ts   the shell's own state as the platform can answer it:
                        cwd and the terminal's foreground group from `/proc`
                        (Linux) or `ps`/`lsof` (macOS), and nothing on Windows
src/main/loginPath.ts    the PATH a macOS app does not inherit: the user's login
                         shell is asked once at startup, before any probe
src/main/multiplexer.ts  the pane of a shell a multiplexer owns: whether the pty
                         child is a tmux client, and the active pane's path and
                         shell pid from the client whose tty is our pty (its own
                         /proc cwd never moves, and its process group always
                         looks idle)
src/main/videoCodec.ts   header-only codec sniff for ISOBMFF (mp4/m4v/mov)
relay/videoCodec.go      the same walk on a host, answering fs:videoCodec so a
                         remote clip is judged before it is streamed
relay/stream.go          fs:readStream: a file pushed as one 32 KiB BLOB frame per
                         read syscall in one request, so a per-file copy has neither
                         a round trip per chunk nor a bar that steps by one
src/main/media.ts        mc-media scheme: ranged audio/video/image stream + live ffmpeg
                         transcode; a relay target's clip or original image is proxied
                         range by range over its connection, so it plays/draws without
                         being copied first
src/main/pdf.ts          poppler-backed PDF pages: page count and every page's
                         shape (pdfinfo), page -> PNG rasterization (pdftocairo),
                         a page's word boxes for the selection layer (pdftotext
                         -bbox-layout), all probed and cached
src/main/ipc/watch.ts    IPC: fs:watch, fs:unwatch; pushes fs:changed
src/main/ipc/git.ts      IPC: git:status, git:file-base, git:watch, git:unwatch,
                         git:commit, git:push, git:restore; pushes git:changed (one
                         watcher per work tree) and git:progress (the phase a commit
                         or push is in, with a push's own object percentage read from
                         its --progress stderr). The writes are local-only (ENOTSUP
                         from the relay); commit stages the paths it is handed
                         (add -A -- <paths>, leaving a deletion already in the
                         index to the commit) and pushes with GIT_TERMINAL_PROMPT=0;
                         restore reads the status once and puts deleted paths back
                         from the index or HEAD
src/main/gitStatus.ts    the `status --porcelain=v2` reader (pure: no Electron)
src/main/ipc/pty.ts      IPC: pty:create/write/resize/kill/state; pushes pty:data,
                         pty:exit, pty:state (the local path; a remote shell's pty
                         lives in the relay)
src/main/relay/registry.ts  the targets and the connection behind each non-local
                         one. ssh launches `monda-relay --connect` (the daemon
                         proxy), root stays an in-process relay. A launch is
                         verified by `hello` before it is handed out, so the
                         bootstrap ssh runs only for a stale or missing relay
src/main/relay/ssh.ts    the one ssh argv: multiplexing (ControlMaster, %C,
                         ControlPersist) and compression, shared by the bootstrap
                         and the channel so they join one authenticated connection
src/main/relay/connection.ts  one target's relay connection: re-dials a dropped
                         ssh with a backoff, re-attaches every pty session at its
                         last output offset, emits target:status
src/main/openRemote.ts   opening a file on a host: fetch it over the target's
                         connection with fs:readStream into a session-local
                         read-only temp copy, then shell.openPath; 64 MiB ceiling,
                         programs refused, progress as open:progress
src/main/remotePreview.ts  the bytes a local reader needs from a host: a cached
                         copy for a PDF (poppler), a model (mesh/FreeCAD) or an
                         image header, under the session's temp tree
src/main/ipc/remote.ts   IPC: targets:list/add/remove, remote:request/retry and
                         remote:open-copy; broadcasts the relays' events
src/main/ipc/window.ts   IPC: window:minimize/toggle-maximize/close/is-maximized
src/main/portal/backend.ts  the file chooser the portal calls: the impl interface
                         on the session bus, one held-open call per dialog,
                         cancelled through the Request object at the handle
src/main/portal/protocol.ts  the portal's options in and its results out (pure:
                         the vardict unwrapped, paths as NUL-terminated bytes,
                         filters as the listing's own globs)
src/main/portal/picker.ts  the dialog window: one per request, placed over the app
                         that asked (its x11 XID, through xwininfo) — or centred
                         on that display when the dialog cannot fit over it — its
                         answer and cancellation, and the close from under it
src/main/portal/install.ts  the `.portal` file, the D-Bus `.service` and the
                         `portals.conf` line that make this the file chooser —
                         user-level, written by `--install-portal`
src/main/ipc/portal.ts   IPC: portal:current, portal:answer, portal:cancel
src/main/ipc/hide.ts     IPC: hide:get, hide:set
src/main/appearance.ts   the remembered palette (light/dark/system) and the
                         animations switch, persisted in userData/appearance.json;
                         the window's backing colour resolves from it
src/main/ipc/appearance.ts  IPC: appearance:get, appearance:set (the setter
                         recolours every window's backing)
src/main/hideMode.ts     hide mode persisted in userData/hide-mode.json
src/main/ipc/keyBar.ts   IPC: keybar:get, keybar:set
src/main/keyBar.ts       whether the function key bar is shown, persisted in
                         userData/key-bar.json
src/main/ipc/quickCd.ts  IPC: quickcd:get, quickcd:set
src/main/quickCd.ts      quick cd directories persisted in userData/quick-cd.json
src/main/pdfView.ts      how a PDF display is sized and turned — a fit (width/page),
                         a scale of the page's own, and quarter-turn rotation —
                         persisted in userData/pdf-view.json;
                         IPC: pdf:view-get, pdf:view-set
src/main/model.ts        the model reader (pure: no Electron except the IPC
                         handlers): a mesh format's bytes read as they stand, a CAD
                         document (STEP/IGES/.fcstd) meshed to STL through FreeCAD
                         (MC_FREECAD), probed once and cached; concurrent requests
                         share one conversion and a cancelled request kills FreeCAD
                         once nobody waits on it; fs:read-model, fs:cancel-model-read,
                         fs:can-render-model
src/main/docImage.ts     a picture a document addresses by URL: fetched by main
                         (the renderer's CSP has no img-src for the web), timed,
                         capped, shrunk and cached; fs:doc-image
src/preload/index.ts     contextBridge -> window.mc (implements McApi)
src/shared/types.ts      DirEntry/DirListing/Result/ImagePreview/PixelSize/Pty* types
src/shared/api.ts        McApi interface (the preload contract)
src/shared/portal.ts     the portal's file dialog as the picker sees it: the
                         request (mode, title, accept label, multiple/directory,
                         filters, choices, the suggested folder and name) and the
                         answer (paths, chosen options, the filter used), plus the
                         save and name chords and the filter glob/MIME matchers
                         the listing and the main protocol share
src/shared/image.ts      extension -> previewable image MIME map
src/shared/pdf.ts        the one PDF extension the panes render in-app, and its MIME
src/shared/doc.ts        the documents the app typesets itself: markdown and mermaid
                         by extension, a markdown file's front-matter fences, and
                         how a reference inside one resolves (relative to its own
                         place, inside an archive too)
src/shared/sheet.ts      CSV/TSV as a spreadsheet document: the lossless parser and
                         writer (BOM, delimiter sniffing, per-cell raw tokens and
                         per-row line endings), cell/row/column edits, labels and
                         TSV clipboard ranges
src/shared/model.ts      the two model families by extension: mesh formats the
                         renderer parses (stl/3mf/obj/ply/gltf) and CAD documents
                         main meshes through FreeCAD (step/iges/fcstd)
src/shared/video.ts      video MIME map, ffmpeg-only extensions, decodable codecs, scheme name
src/shared/audio.ts      audio MIME map: only the containers Chromium's audio stack decodes
src/shared/hide.ts       the `.mchide` name, the toggle key, the two tooltips
src/shared/keyBar.ts     the function key bar's slots — the key each one presses
                         and the word it is captioned with — and the two tooltips
src/shared/viewMode.ts   the pane's two view modes (details/thumbnails), the cycle
                         key and the button's tooltip, the tile-size ladder, and the
                         fallback entrance's pacing numbers
src/main/thumbnail.ts    tiles and clip posters read from main: an image decoded
                         and shrunk to a tile, one frame of a video through ffmpeg,
                         LRU-cached; fs:thumbnail (local only)
src/shared/panes.ts     the pane-centring key (Ctrl+Alt+0) and the divider
                         button's tooltip
src/shared/quickCd.ts    the quick cd key and the two tooltips the title-bar
                         button is spoken with
src/shared/git.ts        the commit key (Ctrl+G) and the git chip's tooltip,
                         spelled once so the key and the pointer door agree
src/shared/transfer.ts   the transfer close (Esc), background (Ctrl+B) and pills
                         (Ctrl+B) keys and their labels, spelled once so the keys
                         and the buttons agree
src/shared/archive.ts    the archive location model: the NUL-joined
                         `<archive>\0<inner>` string, its split/normalize/display
                         helpers, the enterable-extension list, the folder an
                         archive extracts to by default (its name, less the
                         extension), and the compress formats with the name and
                         extension a selection's new archive gets
src/main/archive.ts      the 7z-backed archive reader (pure: no Electron):
                         listing with synthesized dirs, entry reads, folder sums,
                         the tar-inside-a-wrapper chain, and the extraction
                         planner/writer (7z `x -o`, progress, stop)
src/main/compress.ts     the 7z-backed archive writer (pure: no Electron): one
                         `7z a` per format into a temporary name, its progress
                         read from the rewritten stdout line, and the two-pass
                         tar.gz (tar, then gzip) with a monotonic bar
src/renderer/src/App.vue global keyboard model, workspace stack, layout, focus
src/renderer/src/picker/main.ts  the picker window's entry (`picker.html`): mounts
                                 Picker.vue instead of App.vue, sharing the preload
                                 and the styles — no workspace, no tabs
src/renderer/src/picker/Picker.vue  the dialog: a drag header, one FilePanel, its
                                 command line (`TerminalPane` over a local shell,
                                 synced with the pane, Alt+. and Ctrl+O included),
                                 and the accept/cancel footer (`Ctrl+S` answers a
                                 save, `Alt+O` an open or choose-folder request);
                                 Enter answers on a
                                 file and Escape cancels (keys are its own — see
                                 docs/keybindings.md). A save request adds the
                                 name field the pane cannot supply, a request with
                                 portal filters adds the `Alt+F` file-type field:
                                 a multi-column, incrementally searchable popover
                                 that narrows the listing and returns the chosen
                                 filter, and `save-files` answers
                                 the chosen folder with the application's names. It
                                 hosts the same app-wide state and surfaces as a
                                 workspace — `loadPaneState`, `loadPreviewSupport`,
                                 the mounts menu — so its pane is not a lesser one
src/renderer/src/components/TitleBar.vue       frameless title bar, window controls and
                                               the help button (F1's pointer door);
                                               hosts the workspace tab strip
src/renderer/src/components/WorkspaceTabs.vue  the tab strip
src/renderer/src/components/FilePanel.vue      one pane: path bar, list, footer, display
src/renderer/src/components/FindFile.vue       the Find file dialog (Alt+?): the mask,
                                               content and options; the results take the
                                               active pane, not the dialog
src/renderer/src/components/ThumbnailGrid.vue  a pane's rows as a windowed wall of
                                               tiles, when its view mode is thumbnails
src/renderer/src/components/DiskUsage.vue      the pane title's disk-occupancy widget:
                                               `used / total` inside a progress bar,
                                               with the mount point in its tooltip
src/renderer/src/components/TileScaleMenu.vue  the thumbnail wall's tile-size list,
                                               dropped from the magnifier beside the
                                               view switch
src/renderer/src/components/TerminalPane.vue   xterm: collapsed strip / full terminal;
                                               the busy bar above the command line
src/renderer/src/components/KeyBar.vue         the function key bar under the command
                                               line: one slot per function key, and
                                               the chevron that hides and shows it
src/renderer/src/components/ModelViewer.vue    three.js canvas for a 3D model: the
                                               footer thumbnail (auto-turning) and
                                               the display (orbit + wheel zoom)
src/renderer/src/components/ModelWall.vue     the thumbnail wall's 3D tiles: one
                                               WebGL renderer painting every model
                                               through a scissor box (all turning)
src/renderer/src/components/FileViewer.vue     Monaco: the modal overlay (F3/F4) or a
                                               pane's in-place document editor
src/renderer/src/components/MarkdownViewer.vue a typeset document for the display:
                                               markdown through marked + DOMPurify,
                                               front matter through js-yaml, mermaid
                                               fences and `.mmd` through mermaid
                                               (all lazy-loaded)
src/renderer/src/components/SpreadsheetViewer.vue  the CSV/TSV display: a windowed
                                               spreadsheet grid that is also the
                                               editor (cell selection, typing,
                                               copy/paste, undo/redo, add/delete
                                               rows and columns, Ctrl+S save,
                                               read-only inside an archive or past
                                               the read ceiling)
src/renderer/src/components/PaneContextMenu.vue  a row's menu
src/renderer/src/components/HoldRing.vue       the ring on a held right press
src/renderer/src/components/TransferDialog.vue  a running transfer's progress dialog
src/renderer/src/components/TransferPill.vue    a backgrounded transfer, in the title bar
src/renderer/src/components/ConflictDialog.vue  a name collision, and what to do about it
src/renderer/src/components/SelectGroup.vue    the `+`/`-` mask dialog: which names to
                                               mark or unmark
src/renderer/src/components/ColumnAddButton.vue    the column editor's gap "+"
src/renderer/src/components/ColumnDropMarker.vue  the arrow + line insertion point
src/renderer/src/components/ConnectLog.vue       a relay connect's operations, one per
                                                 line: finished steps checked, the
                                                 one under way bright
src/renderer/src/components/HelpOverlay.vue      F1's live interface help: one veil over
                                                 the window, and measured, collision-aware
                                                 callout cards whose pointers aim at the
                                                 element each one is about; a card about
                                                 the surface as a whole floats free, in
                                                 the quietest space, with no pointer
src/renderer/src/lib/help.ts         what F1 says: the callouts as a function of the
                                      pane's mode, the terminal, the cursor's media
                                      and whatever is displayed, each naming a
                                      `data-help` topic the views carry
src/renderer/src/composables/useWorkspace.ts   one tab: its two panes, each on its own
                                               target (the tab's, or one re-pointed),
                                               its shell, cwd sync, a connect's
                                               step log per pane
src/renderer/src/composables/useShell.ts       createShell(id): one shell session
                                               (own process, buffer, cwd, line model)
src/renderer/src/composables/useDirectory.ts   per-pane navigation state + actions
src/renderer/src/composables/useHideMode.ts    the hide mode's on/off state
src/renderer/src/composables/useKeyBar.ts      whether the function key bar is shown:
                                               the app-wide state the chevron toggles
src/renderer/src/composables/useAppearance.ts  the palette (light/dark/system, the
                                               last following the desktop) and the
                                               animations switch, applied to the
                                               document element before the mount
src/renderer/src/components/AppearanceSettings.vue  the palette's three answers and the
                                               animations switch, drawn in the help
                                               screen's panel and in the title
                                               bar's settings popover
src/renderer/src/lib/motion.ts         a Web Animations call the animations switch
                                       answers: run for no time rather than not at
                                       all, since flights settle promises
src/renderer/src/composables/useQuickCd.ts     the app-wide quick cd directory list
src/renderer/src/composables/useTransfers.ts    the window's running transfers and their progress
src/renderer/src/composables/useProgressFill.ts  a byte bar that creeps between
                                                reports at the observed rate, as a
                                                CSS variable per frame (no re-render)
src/renderer/src/composables/usePdfView.ts      the app-wide PDF fit + magnification
src/renderer/src/lib/format.ts        size/date/permission formatting
src/renderer/src/lib/executable.ts    runnable/green rule and `shouldExecute`
                                      (PATHEXT on Windows, an exec bit on Unix)
src/renderer/src/lib/platform.ts      the host platform, as main reports it
src/renderer/src/lib/paths.ts         `parentDir`: both separators, and a drive
                                      root as its own parent; the leading `~`
                                      expansion a dialog's path field gets
                                      against the acting target's home
src/renderer/src/lib/quote.ts         one word quoted for the shell it is typed
                                      into (POSIX single quotes, or `%COMSPEC%`
                                      double quotes) and a directory closed
src/renderer/src/lib/tooltip.ts       every hover text as the app's one chip: a
                                      `title` is adopted while the pointer is on
                                      the element (and put back after it leaves),
                                      `data-tip` for a text built in the DOM
src/renderer/src/lib/keyBar.ts        a key bar slot pressed as the keydown it is
                                      captioned with, so the row and the keyboard
                                      are one gesture
src/shared/selectMask.ts             a `+`/`-` or find mask compiled to a name
                                      matcher: `*`, `?`, `[...]`, everything else
                                      literal; main and the renderer share it
src/renderer/src/lib/archive.ts       the archive-support ref (`fs:can-archive`),
                                      asked once so Enter knows what a `.zip` means
src/renderer/src/lib/paneState.ts     the app-wide state a pane's first listing is
                                      built from — the remembered hide mode and quick
                                      cd list — asked by both the app and the file
                                      dialog, so the dialog's pane is not a stateless one
src/shared/find.ts                    Find file's result limit, and the readable and
                                      relative forms a found row's location is shown in
src/renderer/src/lib/preview.ts       preview target, PlaybackClock, stage requests
src/renderer/src/lib/pdf.ts           the shared page each PDF is on, keyed by file,
                                      plus the stacked document's layout and the one
                                      probe of its page count and page shapes
src/renderer/src/lib/model.ts         model loading off the UI thread: a worker pool
                                      parses bytes into a transferable blueprint,
                                      cached by target+file identity and shared
                                      between callers; a cancelled caller aborts the
                                      IPC read/conversion and the worker parse
src/renderer/src/lib/modelBlueprint.ts the transferable mesh/material/image blueprint
                                      and its cheap three.js instantiation (bounds
                                      precomputed in the worker)
src/renderer/src/lib/modelParse.worker.ts  the parser worker: three.js loaders,
                                      a small XML DOM for 3MF, worker texture decoding
src/renderer/src/lib/modelSerialize.ts the parsed scene -> blueprint serializer
src/renderer/src/lib/monaco.ts        lazy monaco import + worker wiring + language
src/renderer/src/lib/shiki.ts         the highlighter: Shiki's theme, the Monaco
                                      bridge, and one grammar at a time
src/renderer/src/lib/shikiLanguages.ts  generated: a lazy grammar import per Shiki
                                      language
src/renderer/src/lib/fileIcon.ts      per-entry icon: name/extension -> 24x24 svg
                                      (FILENAME_ICONS, EXTENSION_ICONS, fallback text)
src/renderer/src/lib/gitMark.ts       git status -> per-row marks, folder roll-ups,
                                      the deleted paths a listing adds as struck
                                      rows, and the palette they are drawn in
src/renderer/src/lib/commit.ts        a pane's git view -> the commit list's changed
                                      paths and the branch it names
src/renderer/src/lib/diff.ts          the viewer's changed-line view: a line diff
                                      against a HEAD baseline, the changed stretch
                                      within a modified pair trimmed to what differs
                                      and highlighted more strongly, the Monaco
                                      decorations for both inline and side-by-side
                                      views, and the side-by-side alignment spacers
                                      (styles/diff.css; the inline removed side is a
                                      view zone, built in FileViewer.vue)
src/renderer/src/lib/diffFind.ts      the inline diff's find bridge: searches the
                                      removed lines the find widget cannot see and
                                      folds their matches into its navigation
src/renderer/src/lib/hideAnimation.ts how a change to what the hide mode covers is
                                      shown: covered rows squeezed out where they
                                      stood, the rest closing the gap by sliding,
                                      uncovered rows sliding back in
src/renderer/src/lib/swapAnimation.ts how a Ctrl+U exchange is shown: copies of
                                      both panes travelling to the other column,
                                      carrying the display's blur (styles/swap.css)
src/renderer/src/lib/viewTransition.ts  the mode switch as a morph: run the change in
                                      a View Transitions `startViewTransition` so
                                      the named entries fly to their new boxes
src/renderer/src/lib/paneMenu.ts      the context menu's model
```

Styles are referenced inline below: `styles/mark.css`, `styles/sheet.css`, `hold.css`, `notice.css`,
`flash.css`, `help.css`, `hide.css`, `osd.css`, `swap.css`, `tooltip.css`,
`transfer.css`, `view.css`, `viewer.css`, `diff.css`, `columns.css`,
`markdown.css`, `find-progress.css`, `pane-title.css`, all under
`src/renderer/src/`.

## Gotchas

The reasoning behind every rule here is in [`docs/design.md`](docs/design.md).

### Build and packaging

- **TypeScript must stay on 5.x.** `vue-tsc` cannot run against TypeScript 7 (the
  native compiler no longer exposes `./lib/tsc`). Do not upgrade without replacing
  the renderer typechecker.
- **Preload builds to `out/preload/index.mjs`** (ESM), which requires
  `sandbox: false` in `webPreferences`. `src/main/index.ts` probes for `.mjs` then
  `.js` so a CJS build still works.
- **`--noSandbox` in the dev script** is a dev-only workaround: the bundled
  `chrome-sandbox` is not setuid on this machine. Use `npm run dev:sandboxed` once
  the helper is configured correctly.
- **node-pty needs no `electron-rebuild`** — it is N-API based, so the prebuilt
  binary loads unchanged. `postinstall` runs `install-app-deps` regardless, and
  `asarUnpack` keeps the native module extractable.
- **`ELECTRON_RUN_AS_NODE` is set in this shell environment.** Unset it when
  launching Electron directly, or it runs as plain Node:
  `env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron .`
- **The file chooser is a D-Bus service living in main, and `--portal` is how it
  starts.** `dbus-next` stays an external dependency (electron-builder ships it),
  so `out/main/index.js` imports it by name; the backend holds the portal's method
  calls open, so its reply *is* the dialog's answer, and a `Request.Close` is the
  dialog's dismissal. `--install-portal` writes the `.service` and the
  `portals.conf` line under `$XDG_DATA_HOME` / `$XDG_CONFIG_HOME`, and the
  `.portal` file under `$XDG_DATA_HOME` too — except on a portal older than
  1.20.1, which reads backends only from `/usr/share`, where the installer prints
  the one root command instead of writing a file nothing reads. A `--portal`
  launch opens no workspace window and quits with its dialog (or after 30 s with
  none); the single-instance lock means a second launch of the app raises the
  window instead.
- **A save is not the same question as an open, and the three modes must stay
  apart.** `OpenFile` answers a file that is there; `SaveFile` answers a path that
  usually is not, so the picker's footer grows the name field the portal's
  `current_name` seeds and the answer is the pane's folder joined with it — an
  existing path being a `Replace` question the dialog asks itself, since the portal
  only hands the path on. `SaveFiles` is the third shape: the names are the
  application's and only the folder is chosen. The open branch's mark/cursor
  selection rules must never leak into the two saves, and a save inside an archive
  stands down (there is no path to answer at).
- **The portal's file-type filters are the dialog's, not the search's.**
  `Picker.vue` renders them in a `File type` field (always with `All files`)
  whose `Alt+F` shortcut opens a multi-column popover with its own incremental
  search (`filterMatchesQuery`), and applies the chosen one through
  `useDirectory`'s `setRowFilter`, which keeps folders and `..` walkable and
  combines with the listing's own search. The chosen index rides on
  `PickerAnswer.filter` so `selectionFor` returns the matching `current_filter`;
  answering `-1` says no filter, and a MIME-only filter hides nothing. A save's
  name follows that choice through `filterExtension`/`withExtension` (the simple
  glob's suffix replaces the trailing extension, or is appended), and a filter
  without one leaves the name alone. Do not drop the returned filter: FreeCAD's
  export format is chosen by it, so answering without it collapses every export
  to the first `.3mf` filter.
- **The dialog is a pane, so it has the pane's command line and hide mode.**
  `Picker.vue` creates a local shell (a per-window id, because two dialogs can
  be open at once) and hosts the workspace's `TerminalPane` above its footer,
  with the same two-way cwd sync, command settle/re-list/failed-`cd` notice and
  `Ctrl+O` expansion as `useWorkspace.ts`. `Alt+.` toggles the app-wide hide
  mode there too, and the accept button has a chord in every mode (`Ctrl+S` for
  save, `Alt+O` for open / choose-folder, named in its hover text). The command
  line is the dialog's default focus target (a save's
  name field is focused at open); while it is collapsed the dialog consumes the
  keys the pane owns before xterm sees them, and a typed line or an expanded
  terminal keeps its own keys.
- **Every platform's artifact is built on that platform**, by
  `.github/workflows/build.yml` — never cross-built from Linux. There are two
  native pieces: `node-pty` (whose prebuilds differ per OS and arch, and which
  `postinstall`/`npmRebuild` rebuild against the Electron of the machine) and the
  relay (a Go binary of the machine that will run it). Electron-builder refuses
  the shortcut outright — `npm run dist:win` on this box stops with `node-gyp
  does not support cross-compiling native modules from source` — so each job is
  the platform's own machine, and the typecheck it runs is a clean checkout's on
  that platform too.
- **Only the Linux build carries a relay.** The relay is a Go program of the
  machine that runs it — a host — and it is Unix through and through
  (`creack/pty`, `/proc`, `syscall.Stat_t`/`Statfs`, `Setsid`), so Windows could
  not compile it and a macOS build's would be a Mach-O binary no Linux host can
  run. `extraResources` therefore names it under `linux` alone, and
  `src/main/platform.ts`'s `HAS_RELAY` refuses `targets.add` (and any saved ssh
  target) elsewhere with a reason, rather than dialling for ever. macOS and
  Windows browse this machine and nothing else until the Linux relays are bundled
  beside them — see [`docs/platforms.md`](docs/platforms.md).
- **An artifact carries the final file, not another archive of it.** The workflow
  uploads each platform's own product: Windows' unpacked tree (a folder you run
  `Monda Commander.exe` from), its NSIS installer, a `.dmg` per Mac arch, and the
  AppImage and deb apart. The tree is only shippable that way because Windows
  needs no mode bits — `upload-artifact` gives every file `644` and keeps no
  symlinks, which is exactly why a `.app` cannot be an artifact at all (its
  `Contents/MacOS` bits, framework symlinks and code signature would all be
  gone) and the disk image is the Mac's product instead. Nothing is zipped twice:
  `gh run download` unpacks the artifact on the way, and only a browser download
  wraps it once. Artifacts are not public, though — an artifact zip needs a
  signed-in account and expires — so a `v*` tag also publishes the installable
  files as release assets (`gh release create`/`upload` in the workflow's
  `release` job), which are plain URLs anyone can fetch.
- **A Developer ID signature and a notarization ticket are what let a Mac
  download open without a word from Gatekeeper**, and both come from repository
  secrets — `MAC_CERTIFICATE` (a base64 `.p12`), `MAC_CERTIFICATE_PASSWORD`,
  `APPLE_ID`, `APPLE_ID_PASS`, `APPLE_TEAM_ID` — read by the workflow's
  `Package (macOS)` step. Electron-builder does the rest on its own: `CSC_LINK`
  imports the certificate into a throwaway keychain, `mac.identity: '-'` in
  `electron-builder.yml` is replaced on the command line by the certificate's
  own kind (`-c.mac.identity="Developer ID Application"`, a *substring* the
  identity list is filtered by, so a reissued certificate still matches), and
  the three Apple variables make it notarize the bundle with `notarytool` and
  staple the ticket to the `.app` before the disk image is made. There is no
  `notarize:` key in the config because that option only ever switches
  notarization **off** — the credentials' presence is the switch. A build
  without them — a fork's, or a run before the secrets were added — keeps the
  ad-hoc signature, which is the local path too: Apple Silicon refuses a bundle
  that is not signed at all and electron-builder skips signing when it finds no
  identity, so `identity: '-'` stays as the fallback, with the hardened runtime
  on and `build/entitlements.mac.plist` needed to stay launchable under it. Such
  a build carries the quarantine flag and takes one
  `xattr -dr com.apple.quarantine` (the line `docs/platforms.md` gives); the
  signed one needs nothing. The certificate belongs to a team rather than to an
  app, so UHK Agent's signs this too.

### Platforms

- **The shell's own state is the platform's to answer, and a platform that
  cannot says so.** `src/main/shellState.ts` reads a shell's cwd and its
  terminal's foreground process group from `/proc` on Linux, from `ps -o tpgid=`
  and `lsof -d cwd` on macOS (the cwd cached for a second — `lsof` is the
  expensive one — and both refreshed by the renderer's 300ms poll rather than per
  chunk of output), and not at all on Windows, which has neither. A snapshot
  carries `sync: false` there, and the renderer *stands down* rather than
  guessing: `useShell.sync` gates the pane → shell `cd` injection and the
  terminal's busy rule only (a full-screen program on the alternate screen still
  reads as busy). Absent `sync` means yes, which is how a remote relay's answer
  arrives.
- **macOS is asked for its PATH once, at startup.** A Finder launch inherits
  launchd's `/usr/bin:/bin:/usr/sbin:/sbin`, where Homebrew's git, ffmpeg,
  poppler, 7z and FreeCAD are not; `src/main/loginPath.ts` runs `$SHELL -ilc
  'printf %s "$PATH"'` synchronously before the window (a slow rc file cannot
  hold it, there is a timeout, and a PATH with a space is refused rather than
  adopted), and the terminal's shell is started as a login shell (`$SHELL -l`) the
  way Terminal does. `MONDA_SHELL` overrides which shell that is, on any
  platform.
- **Mounts and ownership are read where the platform keeps them.** The mount
  table is `/proc/self/mountinfo` on Linux, `mount`'s own lines on macOS (first
  ` on `, last ` (`), and the drive letters on Windows (a letter that answers
  `statfs` is one) — cached for seconds, because two of those are processes. A
  stat on Windows has no owner, so `identityOf` answers nulls there and the footer
  draws no `0:0`.
- **What is a program, and how a word is quoted, are the shell's.** The green
  rule is an exec bit on Unix and a PATHEXT name on Windows; `shouldExecute` is
  false there, because there is no POSIX prompt to type a path into and
  ShellExecute is what runs a program (a green Windows row is still opened by the
  system, and the colour says so). `src/renderer/src/lib/quote.ts` writes POSIX
  single quotes or `%COMSPEC%` double quotes; `parentDir` keeps `C:\` its own
  parent, since slicing it leaves `C:`, "the current directory on that drive".
- **The portal and the privileged target do not exist off Linux**, and say so
  rather than failing: `startPortalBackend` returns early, `--install-portal`
  answers with the reason, and `TargetRegistry.init` does not create the root
  target. See [`docs/platforms.md`](docs/platforms.md) for what each platform
  gained and what is still missing.

### Window and shell

- **The window is frameless** (`frame: false`); `TitleBar.vue` replaces the OS
  decoration. Moving it depends on `-webkit-app-region`: the header is
  `drag-region` and interactive children must be `no-drag`, or a new control
  silently swallows clicks. Double-click-to-maximize must key off `button`
  targets, not `no-drag` ones, or the tab strip (`no-drag flex-1`) eats every
  double-click on the bar's empty middle.
- **The app is a stack of workspaces**, one tab each; a workspace owns its panes
  and its shell, only the active one is rendered, and a returning tab replays its
  session buffer.
- **The shell outlives its view.** `TerminalPane` must not kill the shell on
  unmount — only `shell.dispose()` on tab close does, and then only for a local
  shell: a relay shell is detached, not ended. `attachTerminal` does not drain the
  output buffer, and a workspace object survives tab switches, so a remount
  re-attaches instead of respawning.
- **The collapsed strip is the shell, so its input line is state we model.**
  `shell.inputLine` (one per workspace) is fed from `onData`; it decides whether
  `Enter` runs the line or activates the panel entry. It cannot see what readline
  draws itself (Up/Ctrl+P recall, completion, yank), so the panes' keys ask the
  terminal whether the line is occupied through `TerminalPane.lineHasContent()`
  (the cursor against the remembered prompt end), which is what keeps the arrows
  on the line rather than on the clip after a history recall.
- **The panel and the shell keep their cwd in sync in both directions**, which
  needs a guard: the shell announces its cwd and prompt state as they change
  (`pty:state`, pushed by main and by the relay; see "The shell announces its
  state"), so `pendingPush` in `useWorkspace.ts` marks the path we asked for so a
  read in flight cannot bounce the panel back, and injection is gated on
  `pty:state` reporting the shell is at a prompt.
- **Panel→shell sync types a real `cd` into a real prompt**, so the injected line
  erases its own echo (`printf '\033[1A\033[2K'`), deletes its own history entry
  (`history -d "$HISTCMD"`, guarded on `$BASH_VERSION`) and is *not*
  space-prefixed (`HISTCONTROL=ignorespace` would misnumber it). It needs a spare
  row, so `refit()` clamps the terminal to ≥2 rows; the strip clips to exactly the
  **cursor's** row (`applyStripViewport`), and the host carries no vertical
  padding because `overflow: hidden` clips at the padding box.
- **`pty:state` is Linux-only** (`/proc/<pid>/cwd`, `tpgid`); elsewhere it reports
  `idle: false`, which disables injection rather than guessing.
- **A shell a multiplexer owns is asked of the multiplexer.** `bash` running
  `tmux attach` (a host's login file often does it) hands the pty to tmux's client,
  and that client's `/proc` cwd is where tmux started and never moves while the
  pane's shell `cd`s — so the panel would sit still for ever. `main/multiplexer.ts`
  and the relay's `paneOf` detect the client (tmux in the process title, or a
  tmux child) and take `pane_current_path` **and `pane_pid`** from the client whose
  `client_tty` is our pty, listed through the sockets in the user's tmux socket
  directory. The pid matters as much as the path: the client shares bash's process
  group, so `idle` would be true for ever, while the pane's own shell goes busy
  when a command runs. Asked once the output settles (120ms), not per chunk, and
  the detection is cached 250ms because a shell may start or leave one at any
  prompt (a poll asks at once, being the safety net for a missed push); with no
  client answering, the child's `/proc` directory stands. A daemon that predates
  this is replaced — `RELAY_VERSION` covers a change in what an answer *means*, not
  only a new op.
- **A `cd` typed at the prompt that did not take is said in the pane's notice.**
  The command line is the real shell, so the shell's own complaint lands a row
  above the prompt the collapsed strip shows — `Ctrl+O` is the only way to see it
  otherwise. `useWorkspace` reads the submitted line off `shell.lastCommand` (the
  *model's* line; a history recall is not captured), and once the command settles,
  a `cd`/`pushd` whose shell cwd is unchanged is checked against the filesystem
  (`lib/directoryChange.ts`): a target that is not a directory is reported, a
  `cd .` that asked for where the shell already was is not. Only an explicit
  plain path is judged — a `~user`, `$VAR`, glob or escape is left to the shell.
  The notice is set after the post-command re-lists land, so they do not wipe the
  notice by clearing a stale error.

### Persistent remote sessions

- **A connect says what it is actually doing, line by line.** `RelayProgress`
  reports each real operation — opening the ssh channel, checking the host's
  relay, uploading it (with the binary's size), starting it, checking the version
  it answers — as a *step* sent when it starts. `useWorkspace.connectLog(side)`
  collects them, one log per pane, a repeat in a row being the same line: a
  connect is a pane's, since a pane may be re-pointed on its own. A tab opened on
  a host brings both panes up on that one connection, so their logs hold the same
  steps and `App.vue` draws one of them (`ConnectLog.vue`) across the whole pane
  row, under the phase+fill bar, until both panes have their listing; a pane
  re-pointed by Alt+H is the one pane's wait, and `FilePanel` draws its bar and
  log **in that pane** — over the title and the empty body, where the gesture was
  made. The pane's own final `Loading the home directory…` keeps the last connect
  step from looking stuck. The target picker draws the same list for an `add`,
  because that is where a newly added host's wait happens — the workspace then
  opens already connected. Only ssh: `root@localhost` is up at once, so it stays
  an ordinary busy listing.
- **A remote relay is a daemon, not the ssh child.** `monda-relay --server` holds
  the ptys on a unix socket under the user's home; ssh launches `--connect`, a thin
  proxy to it, so a dropped channel leaves the shells running. The daemon is
  started detached (`setsid`) and replaced when its sidecar version file is stale,
  so an app upgrade never talks a new protocol to an old daemon. Root stays
  in-process and session-scoped — no always-on privileged daemon. Reasoning in
  [`docs/design.md`](docs/design.md), "A drop is a reconnect, not an error".
- **A drop is a reconnect, not an error.** `TargetConnection`
  (`src/main/relay/connection.ts`) re-dials with a backoff and re-attaches each
  shell; `pty:attach` resumes from the absolute output offset the app last applied,
  so the terminal is whole across the gap. Requests made mid-outage wait for the
  retry rather than dialling their own. The renderer only paints the reconnecting
  bar and re-lists on the way back — main replays into the same `pty:data` stream,
  so nothing above the bridge knows a reconnect happened.
- **Opening a file on a host is a local copy, not a remote launch.**
  `openRemoteCopy` (`src/main/openRemote.ts`) fetches it with `fs:readStream` over
  the target's connection into a session-local `0400` copy and hands that to
  `shell.openPath`; 64 MiB ceiling, programs/`.desktop` refused, no write-back
  (F4 edits, F5 keeps). The row draws the same bottom hairline the playing row
  draws while it copies. `fs:stat`'s `follow` is what lets a symlink to a regular
  file open while a FIFO is refused before a read can block. Reasoning in
  [`docs/design.md`](docs/design.md), "Opening a file on a host is a copy here".
- **A remote preview follows the asking pane, not the pane drawing it.** A display
  is rendered by the other pane, so `StageRequest.api` carries the asking pane's
  target and every read the stage makes goes through it — an image, a document's
  relative pictures, a PDF's pages, a model's bytes, a clip's stream. Documents and
  archive images use `fs:read`/`fs:readImage`; a file's original image, video and
  audio stream through `mc-media` with the target in the URL (ranged over the
  relay, so an enlarged image is never the 512px footer thumbnail); a PDF or a
  model is copied under the session's temp tree by `src/main/remotePreview.ts`
  and the local reader is
  pointed at it (an image's shape is read from a small prefix instead), with the
  same row hairline from `preview:progress` while it copies. A remote
  clip that needs an encode is the one
  exception: it is opened here instead of shown, since ffmpeg needs a local file.
- **A relay watch belongs to the connection.** `stopWatchesFor` drops a
  connection's watches when it ends, so a pane's `reconnect()` clears its watch
  bookkeeping to make the re-list re-register both the directory watch and the
  work-tree watch.
- **Byte replay cannot make a resize across a gap perfect** — the pty keeps its old
  size while the link is down, so a full-screen TUI can scramble for one frame
  until its program repaints. Always-clean resize and attach-from-scratch (an app
  restart) are the grid model's job; the `pty:attach` handshake is shaped to allow
  that behind the same door.
- **One shell per ssh host.** A remote (`kind: 'ssh'`) shell's session name is
  `session:<target>`, so closing a tab detaches it and opening the host again — a
  new tab, or the app restarted — attaches back to the same shell; quitting the app
  only drops the channel. Nothing reaps a live session on a timer: it lives until
  it exits. `pty:create` is attach-or-create, the way `tmux new -A` is, and a
  freshly spawned shell is attached only after it is created so its prompt does not
  race a live event.
- **A reattach replay is addressed to the view that asked** (`PtySpawnOptions.view`,
  a token each shell generates), so a second tab on one host does not render the
  session's history twice; live output is untagged and taken by every tab. Two tabs
  on a host are two clients of one shell, and the panel ↔ shell cwd sync is per
  workspace, so they pull each other to the same directory — the common case is one
  tab per host.
- **Only ssh is shared.** `root@localhost` speaks the same protocol but its session
  is the workspace's own and its shell ends with its tab — its relay is the app's
  own `pkexec` child, not a host daemon, and a privileged shell is the last thing to
  leave running with no tab to show it. A local shell likewise has no daemon and no
  replay buffer in main. Both are per-workspace and `pty:kill` on tab close;
  persistence and the per-host session name are the *ssh* property.
- **Connecting costs one handshake, not three.** Every ssh the app runs
  (`src/main/relay/ssh.ts`) shares one authenticated connection —
  `ControlMaster`/`ControlPath=…/%C`/`ControlPersist`, sockets in a private temp
  directory, never `~/.ssh`, because the app must not adopt the user's own
  sessions. The daemon is asked `hello` before anything is installed: its
  `version` is the check the bootstrap ssh used to make, so a current host opens
  with no bootstrap at all, and only a missing, dead or stale daemon runs
  `ensureRemoteRelay`, which is one ssh for both `$HOME` and `--version`.
  Measured on a 44 ms link: 0.81 s to a first listing against ~2.3 s, and ~0.15 s
  to a second workspace on a connected host. Reasoning in
  [`docs/design.md`](docs/design.md), "Connecting costs one handshake".
- **The bundled relay is asked its own version before it is uploaded.** A
  `RELAY_VERSION` bump without `npm run build:relay` (or a package carrying an old
  binary) is the app's own fault, so `bundledRelayVersion` refuses it before any
  ssh or 4 MB, and the failure is a `PermanentRelayError`: `TargetConnection` does
  not re-dial it (that would re-upload the same binary every ten seconds), while
  every network failure keeps its backoff. A later gesture still retries.
- **`relayVersion` (`relay/main.go`) and `RELAY_VERSION` (`src/main/relay/paths.ts`)
  move together**; adding a protocol operation is what bumps them, and so is
  changing what an existing one *takes* or what its answer means (the hide writes
  take a list of names now).
- **Root's password dialog is raised only when the user asks.** A root launch goes
  through `pkexec`, and polkit's dialog is raised by *launching* — so a launch
  that was dismissed or refused must never be retried by the app. `registry.launch`
  asks the root client `hello` before handing it out (otherwise the client is
  adopted as `connected` while `pkexec` still waits, and the refusal arrives as a
  reconnect, which re-prompts), and a privileged launch that did not come up
  becomes a `UserDecisionError` (126 is a dismissed dialog, 127 an authorisation
  polkit could not obtain): `TargetConnection` holds it in `awaitingUser`, every
  request refuses with the message instead of dialling, and only `retry()` — the
  `Try again` button in the pane's notice, or `Ctrl+R` (a pane's Reread), both
  `useDirectory.refresh` — clears it. Without that, a shell's `pty:state` poll or
  a closing tab raises the dialog once a second for ever.
  Reasoning in [`docs/design.md`](docs/design.md), "Root asks once, and only when
  asked".

### Directory listing

- **A listing carries its marks and its meter.** `DirListing.git` and
  `DirListing.disk` are read with the rows — main and the relay both fill them,
  concurrently with the directory rather than after it — so a pane's git dots and
  the title bar's occupancy bar arrive with the listing instead of a round trip
  behind it. `git:status` is left for `git:changed`, where no listing carries it.
  The status has a budget (`GIT_BUDGET_MS`, `listingGitBudget`); a work tree slow
  enough to miss it comes back with `gitPending`, and the pane asks git for the
  marks on its own, so a pathological repository never holds up its own rows.
- **A pane's directory is watched, not polled.** Main refcounts watchers per
  webContents id, *not* per directory (two panes can share one). Notifications are
  debounced (200ms trailing, never later than 750ms after a burst's first event).
- **A refresh highlights what changed.** `fresh` → `flash-row` → `flash-sweep`
  (`styles/flash.css`); the clear timer is re-armed by every refresh; a batch over
  150 entries is skipped.
- **Only changes made behind the app's back sweep — and the single file an
  operation is still writing.** `beginSelfChange` / `endSelfChange` in
  `useDirectory` mark an operation the user asked for: `markFresh` sweeps nothing
  on a path's *first* sighting while it runs (a copied small file, or the folder
  `mkdir` just made), and sweeps a path only when it changed on the *previous*
  re-list too — a file still being written. The swept set is *replaced* on each
  re-list (`pendingFresh` holds the last diff, `liveFresh` what is sweeping), so a
  long copy lights the one file it is on, not every file it has already finished;
  `endSelfChange` then drops the last file and starts a 1000ms tail that covers the
  watcher's delayed report. `App.vue` wraps the app's own file operations on the
  panes as self-changes. A command typed at the prompt is deliberately not muted:
  the shell is another program writing behind the pane's back, so what it creates
  or rewrites sweeps on the post-command re-list.
- **The columns sort, and can be dragged into another order.** A header click
  cycles its column: ascending if it was not the sort, otherwise ascending ⇄
  descending; the sorted header draws its direction (↓ ascending, ↑ descending)
  to the right of its name. Folders stay in front whatever the column, the name
  is the always-ascending tie-break (so default = the old order), and the `..`
  row is prepended rather than sorted. `sortKey`/`sortDir`/`columnOrder` live in
  the *pane* (`useDirectory`), and `columnOrder` is the one source the header and
  every row's cells read, so the name column (icon, name, symlink target
  included) can be dragged anywhere. The drag shows an **insertion point — a gap
  between two headers**, not a highlight on a column: the gap is read from which
  column's midpoint the pointer has passed, the two gaps beside the dragged
  column are not offered (nothing would move), and `moveColumn` takes that gap
  index and corrects it for the column being lifted out. The point is a white
  line down the header with a downward triangle as its upward elongation, the
  triangle overshooting the header's top over the pane title
  (`ColumnDropMarker.vue`); it is drawn once at the header's level (only the
  header's box can hold something that overshoots it), positioned by the gap's
  measured x. The drag image is a chip built by `setDragImage` from an offscreen
  clone, not the browser's bare-text image of a transparent button, so it carries
  its background. A drop reorders without also sorting (the drag's end is timed),
  and the header gives DOM focus back on the way out — dragging must not
  `preventDefault` its `mousedown`. Reasoning in
  [`docs/design.md`](docs/design.md).
- **The columns can also be built, not only rearranged.** `Alt+E`, the icon
  pinned to the right edge of the header (shown on hover), or a right-click
  anywhere on the header bar puts the pane's
  `columnEdit` mode on: each header becomes one bordered, rounded capsule holding
  a grip, a `<select>` of column types — Name, Size, Modified, Accessed, Changed,
  Mode, Mode (num), User, Group, Links — and a remove button (hairline dividers
  between the three), with an
  add button *outside* the capsule in every gap (before each column and after the
  last), outlined like the capsule it stands beside. The name
  column cannot be removed. Adding opens the new column's picker (a `showPicker`
  on the next tick, the add being a real click). The grip is what drags a column
  to a new place while editing — a picker and buttons cannot be the drag, or the
  picker could not be opened — and the column's wrapper carries `data-column`, so
  the shared gap logic is unchanged. Types are unique among the columns, so
  pickers grey out the ones already shown and an add inserts the first unused
  type; changing the sorted column's type hands it the sort, dropping it falls
  back to the first column left. The picker stops its own `mousedown` so
  `focusPanes` cannot steal focus before the list opens, and the list is the
  platform's *customizable* select — `appearance: base-select`, the list drawn in
  the page as `::picker(select)` — rather than a stock `<select>`'s popup: a popup
  is a window of its own, whose first frame is the platform's white before its own
  paint, so it flashed light for a moment as it opened. Because the list is in the
  page its keys reach the app, so `onKeydown` in App.vue steps out for a key aimed
  at an `:open` `.column-select` and the arrows, Enter, Escape and type-ahead stay
  the platform's listbox's. The list reserves no scrollbar (`scrollbar-width:
  none`): the platform's own 15px bar was drawn while the picker first opened and
  dropped once the pointer entered it, narrowing the whole list under the pointer.
  The seven column types are all there is, so no bar is wanted — the wheel still
  scrolls a list in a window too short for it. The mode is
  the keyboard's too: the pane holds a `columnFocus` (the column the keys act on,
  moved by the arrows and set by a click), and while `columnEdit` is on App.vue
  claims the arrows/Home/End to move it, Enter to open its picker, Insert to add
  after it, Delete to drop it, and Alt+Left/Right to re-order it. Reasoning in
  [`docs/design.md`](docs/design.md).
- **Every column is a sort key, and the set is the orthodox one.** `COLUMN_TYPES`
  is Name, Size, Modified, Accessed, Changed, Mode, Mode (num), User, Group and
  Links, each drawn from the entry's own metadata and each ordering the listing
  (`SortKey`): showing and sorting are the same questions. Accessed and Changed
  are the access and change times (`ls -lu`, `ls -lc`) and Links the hard-link
  count (`ls -li`), read by main's `readEntry` and by the relay's `statExtra` (a
  file per platform, since the stat spells the times differently), and null where
  the source keeps none (an archive's entries, a quick cd bookmark): the cell
  stays blank and the sort reads zero.
- **The pane's row list must contain only entries.** The status notice is a
  sibling of the `<ul>`, never an `<li>` (an extra `<li>` shifts every index). The
  notice travels (`styles/notice.css`) and is keyed by its text.
- **A pane can draw its rows as a wall of thumbnails, cycled by `Alt+T`.** The
  mode is the pane's own (`state.viewMode` in `useDirectory`), like its sort and
  columns, and it is the *same rows*: the cursor, marks, filter, order, watcher,
  transfers and row menu are untouched — only the drawing changes. `ThumbnailGrid`
  does its own windowing, page arithmetic and scroll-into-view on a cell pitch
  (the listing's `ROW_HEIGHT` geometry does not carry over), and the pane's
  `cellsPerRow`, which the view measures, is what lets App.vue move the cursor a
  whole row on the up/down arrows; `←`/`→` step a cell rather than seeking the clip
  in the wall. The header (and the column editor) belongs to the details listing
  and is hidden with the wall; `Alt+E` brings the listing back first. A switch
  between the modes is a *morph*: every visible entry is named in both layouts and
  the change runs in a View Transitions `startViewTransition`
  (`lib/viewTransition.ts`), so the entries fly and resize from the row they were
  to the tile they become; the staggered rise in `styles/view.css` is the fallback
  for an engine without one. A switch asked for while one is still flying waits for
  that flight to land (`withViewTransition`): the browser skips a transition started
  mid-flight, and the second toggle would land with no animation at all. The
  switch's own icon travels with that morph and no other (`view-icon-0`..
  `view-icon-3`; `withViewTransition`'s `flightClass`): the
  drawing is four pieces, so the listing's three bars move and resize into three of
  the wall's squares and the fourth, already in its place, fades in where it stands
  — not grown out of a point, which reads as an object being conjured — where a
  transfer's morph leaves the icon still. Nothing expensive runs during the
  flight: the tile reads and the model wall (its WebGL context, its parses — and,
  on the way out, its teardown) are held back until `morphing` is false, so the
  wall appears once the entries have settled. Leaving the wall also hides its
  canvas before the old state is captured (`ThumbnailGrid.hideModels`): the canvas
  is not part of any named tile, so a live one is copied whole into the morph and
  left floating in the root while the boxes fly out from under it. The tiles are
  sized with `Ctrl+=` / `Ctrl+-` / `Ctrl+0` (`THUMB_SCALE_STEPS`, per pane as
  `thumbStep`): the grid animates its own scale a frame at a time and re-measures,
  so the model wall — which measures each tile's box every frame — grows the models
  inside their boxes.
  A title-bar magnifier group, shown only while the wall is up and leftward of the
  view switch, is the same ladder by pointer: `−`, the magnifier's tile-size list
  (`TileScaleMenu`, the app's menu like the filesystems one) and `+`, with the
  wheel anywhere on the group stepping it too. It arrives and leaves by *growing*:
  the group is always in the title bar, a box opening from no width (`max-width: 0`
  → `10rem`, `overflow: hidden`, its segments hung on the view-switch edge) whose
  buttons are `inert` while closed, and its own `gap-2` is swallowed by a negative
  margin while closed so the occupancy chip sits one ordinary gap from the view
  switch rather than two around nothing. The chip beside it is pushed along —
  by that box's own transition on the doors that are not a mode switch (quick cd, or
  a column edit bringing the listing back), and by the mode's
  flight otherwise, where the box is named (`view-magnifier`, only the active pane's)
  and faded in with it, its snapshots pinned to the box's height (`height: 100%`, or
  the browser's `height: auto` would shrink the group vertically as it narrowed), and
  everything the growth pushes is named for the same flight — the occupancy chip
  (`view-usage`), the git chip, the commit list's exit and find's stop and close —
  so each slides from where it stood to where the opened box leaves it instead of
  jumping. The title bar's
  controls transition their background only (`transition-[background-color]`), never
  their colour: that is the pane's own, and a tab switch must not fade the magnifier's
  outline or the view switch's drawing. A view morph is deliberately *not* used for
  the zoom, a snapshot being exactly what would freeze them. A tile's
  picture is read from main as a *tile* (`fs:thumbnail` decodes and shrinks with
  `nativeImage`; a clip is one ffmpeg frame), never as the whole file — the
  status-bar preview handing a ≤16 MiB file over whole would be ruinous sixty
  times over. A tile carries the row's git dot too — `rowMarkFor`/`dotStyle` live
  in `lib/gitMark.ts` and both the listing and the wall read them, so the dot is
  one reader's answer whichever way the row is drawn — in the wall it rides the
  picture box's bottom-right corner (a model is framed with margin, so the
  transparent canvas there never hides it). 3D tiles turn
  too, by *one* shared renderer (`ModelWall`): one WebGL context per tile would
  exhaust the browser's contexts (`ModelViewer` gives its own back on unmount for
  the same reason), so every model is painted through a scissor box the size of
  its tile, in an async chunk fetched only where the folder could hold a model. A
  model that will not read or parse falls back to its icon; a remote pane's
  pictures and clips draw icons too (the relay has no resize step), but a model's
  bytes come through the target's own API, so it turns like a local one. In the wall
  the footer keeps no preview of a model (a second WebGL context and a re-read per
  cursor step is what stutters the rotation), so a display is revealed out of the
  cursor's *tile* instead — `ThumbnailGrid.cellRect`, reached from
  `previewRect`/`previewBarRect`. Reasoning in
  [`docs/design.md`](docs/design.md).

### The hide mode

- **A `.mchide` file puts a directory in hide mode.** It is a list of names, one
  per line; main reports them in `DirListing.hiddenNames` and the *pane* filters.
  Read and write go through one parser each (`parseHiddenNames`, `main/ipc/fs.ts`).
  `fs:hide-add` takes a *list* of names — the menu hands it the marked set in one
  call, so the file is read and appended to once and a remote pane pays one round
  trip (`HideOutcome.refused` carries the names the format cannot spell, which are
  the only ones left out), adds a leading newline when needed, switches the mode
  *on*, and flags the change as the app's own.
  `fs:hide-remove` is the menu's other half: offered for a row the folder lists,
  which is the row that is on screen only because the mode is *off*, it takes the
  same list and drops the lines naming them — the rest of the file, blank lines and
  comments included, is rewritten as it was read — leaves names it does not list
  alone, never creates the file, and leaves the mode where it is. Both are refused
  inside an archive (`ENOTSUP`).
- **The hide mode is one remembered state for the whole app.** `toggleHideMode`
  is a module-level ref; covered marks are dropped (`pruneSelection`); it is
  persisted via `hide:get`/`hide:set` to `userData/hide-mode.json` and read once
  on mount before the first listing. Alt+. is claimed *after* the
  expanded-terminal check. The pane title bar's icon is one eye whose slash draws
  itself across when the mode goes on and retracts when it goes off — the eye never
  swaps glyphs — drawn in the title text's color, never gold. Where the folder has no
  list the icon is not drawn at all, so a toggle slides it in showing the new state,
  keeps it a moment after the last press (each press restarts the wait), and slides
  it back out; only the flash is animated — an icon that belongs there appears and
  leaves at once. The panes watch `hideToggleTick`, not `hideMode`, so the
  remembered mode read at startup flashes nothing.
- **A row the mode covers leaves by collapsing where it stood** — squeezed out
  while everything below slides up to close the gap; an uncovered row slides back
  down into the room it opens (`lib/hideAnimation.ts`, `styles/hide.css`). Only a
  real change to the mode's coverage animates: `state.hideTick` is what marks one
  (a toggle, or a `.mchide` write a refresh picked up), so a navigation, a sort and
  an ordinary refresh leave their rows alone. The view does the animating, not the
  controller: it keeps the entries it rendered last, copies the covered ones out of
  the DOM *before* the render (there is nothing left to copy afterwards), and hands
  the module how an index is placed — the listing's `index * ROW_HEIGHT` rows, the
  thumbnail wall's grid cell — so the surviving entries are nudged by a transform
  in the pane's already-new layout, nothing measured and nothing else moved. Both
  drawings of a pane's listing animate (`FilePanel` and `ThumbnailGrid` each run the
  same pre-render watch); a wall tile travels both ways to its new cell and its
  copy shrinks whole rather than squeezing, because it is roughly square. The
  copies are appended to the `<ul>` as `.hide-ghost` (which is why it is
  `relative`), out of the flow and off the pointer.

### Quick cd

- **Quick cd replaces the pane's rows, not the pane's place.** `Alt+C` is a mode of
  the *pane* (`state.quickCd` in `useDirectory`): while it is on,
  `allRows`/`entries`/`cursor` are the bookmarked directory paths, so every cursor
  move, page jump, scroll and row lookup works unchanged, while `state.path` — with
  its watcher, its title and the shell sync — is left alone. The listing the pane
  was showing is held aside (`browseListing`) and given back on `Escape`, exactly
  as it was.
- **The list belongs to the target, and lives on that host** (`quickCdDirsFor`
  in `useQuickCd`, keyed by `Target.id`): a bookmark names a path on one machine
  as one user sees it, so the local target persists in `userData/quick-cd.json`
  while a relay target reads and writes `~/.config/monda/quick-cd.json` on that
  host through the relay's `quickcd:get`/`quickcd:set`. A pane loads its target's
  list (and that target's home, for the `~` labels) with its first directory in
  `init`; the local list is also loaded once before a pane walks its first
  directory (`loadPaneState`, `lib/paneState.ts` — which the file dialog's pane
  calls too, or `Alt+C` there would be an empty list). Two panes on one target
  share the cached list and see each other's edits, while panes on different
  targets never share a list. Alt+C is claimed *after* the expanded-terminal
  check (so a real terminal keeps its Alt+C, readline's capitalize-word); the
  column editor moved to Alt+E.
- **A bookmark is an ordinary `PaneEntry`** of kind `directory` whose `name` is its
  path with the target's home directory shown as `~` (`quickCdLabel`), so the row
  machinery needs nothing for it. It carries no size, date
  or mode, so the pane draws only the name column and hides the header with the
  rest. A navigation *leaves the mode* (`navigateTo` calls `toggleQuickCd`) — that
  is what keeps a `cd` typed at the prompt from landing under a list that is no
  longer the one being shown. The incremental search is opened with the mode
  (entering sets `searchActive`, and `applyFilter` runs over the bookmarks): the
  arrows move what the filter leaves while Left/Right and printable keys edit the
  query.
- **The row menu edits the list.** On a folder row it offers `Add to quick cd` (or
  the pane's own folder from any other row); on a row *of the list* it offers
  `Move up`/`Move down` (`Alt+Up`/`Alt+Down`) and `Remove from quick cd`. The order
  is the user's and is never sorted — an add appends, and `reorderQuickCd` swaps a
  row with its neighbour. **A row is also dragged into place:** the gesture names a
  *gap* between two rows (`quickCdGapAt` measures the rows on screen, and the two
  gaps beside the dragged row itself show no insertion line), and `moveQuickCdRow`
  resolves that gap against the visible neighbours before `moveQuickCdTo` takes the
  index among the others — so with a filter up the bookmark lands beside the row it
  was dropped at, not at an absolute place behind it. `setSelected`/`isSelected` are
  no-ops in the mode, so a right-press on a bookmark opens the menu and never paints
  a mark. An empty list
  is said in the pane's notice, and a write that fails is put back and said there
  too (`changeQuickCd`), so the rows never show an entry the next launch will not
  have.
- **The mode has a pointer door.** A star button in the pane *title bar*
  (`FilePanel.vue`, beside the hide eye) toggles it — not in the header, which the
  mode hides, so the way out would vanish with it. It is a state as much as a
  switch (filled for on, outline for off), keeps the title's own color rather than
  the gold a mark takes, and reads `QUICK_CD_TOOLTIP`/`QUICK_CD_LEAVE_TOOLTIP` from
  `shared/quickCd.ts`. Building the list stays the row menu's alone. The occupancy
  chip and the view switch stand down while the mode is on — the meter would read
  `state.path`, which the mode leaves where it was, and a bookmark has no picture
  to draw a wall of — so the star is the title's one control besides the name.
  `Alt+T` is refused there too (`FilePanel.toggleView`), or it would set a view
  that only appears once the list is left.

### The pane title's controls

- **A control that arrives in or leaves the title grows rather than blinks.**
  Everything whose presence follows the pane's mode — find's stop and exit, the
  commit list's exit, the git chip, the occupancy chip, the view switch, the quick
  cd star, the hide eye, and the pane's host chip on the title's other side — is a
  `<Transition name="title-slot">` around the one element that is `v-if`'d, and
  `styles/pane-title.css` animates its `width` from nothing to its own box — and
  its side padding and hairline with it, because a `border-box` width of zero
  still draws those — swallowing the space beside it so the chips it stood between
  keep their own; the chips beside it are pushed along rather than switched places
  with it. The title bar carries `interpolate-size: allow-keywords` — inherited,
  and the only place in the app — which is what lets a chip sized by its content
  (the git and occupancy chips) travel as readily as a 20px button. The swallowed
  space has three shapes: the row's gap on the left (`title-slot`), the git
  chip's own `-mx-1` which is already that gap (`title-slot-flush`), and the host
  chip's own `mr-2` in the text group, where there is no gap at all
  (`title-slot-leading`). The wall's magnifier keeps its own `max-width` grow
  (`view.css`) because the view morph names it, and the hide eye keeps
  `hide-badge` for a flash visit, which holds a moment before it leaves
  (`styles/hide.css`). The title's *words* are not animated: a mode's name
  replaces the path with the mode.

### Disk occupancy

- **A pane's title bar shows how full its filesystem is, left of the hide icon.**
  It is drawn outside quick cd only: that list is not the folder the meter reads
  (`state.path` stays where it was), so the chip would describe something the
  user is not looking at. `fs:disk-usage` reads `statfs` for the pane's path
  (`DiskUsage`: `total`, `used`
  as `df` counts it, `free` as what the user may still write), answered for the
  archive file itself inside an archive and by the relay's `syscall.Statfs` on a
  remote. The pane re-reads it on every navigation and refresh, token-guarded so
  a slow answer for a directory already left cannot land, and its tooltip names
  the filesystem's mount point (`/proc/self/mountinfo`, longest match, so a nested
  mount answers with the inner one). `DiskUsage.vue` is one progress bar with
  `used / total` (`2.1T / 4T`) written *inside* it, filled in the pane's own
  accent blue (the inactive selection grey on an unfocused pane) → gold → red as
  it fills; the label is white on the dark track and near-black over the warning
  gold and the full red — the two fills white sits poorly on — the two copies
  clipped to complementary sides of the fill's edge so no glyph is ever drawn
  twice (an overlapping copy leaves a pale ghost round the dark one) and a reading
  can cross that edge mid-word, and the bar is sized to its own numbers under a
  hairline border. The chip matches the title bar's other controls: 20px tall, so
  its meter is 18px inside the 1px border above and below (the `DiskMeter`'s
  `height` prop — the default `h-4` left it two pixels short, and the filesystems
  list passes `h-3` for its rows), and rounded like them (`rounded`, its meter
  `rounded-[3px]` inside the border) rather than the 2px it carried alone.
- **The chip is a button: it drops the machine's filesystems down from it.**
  `fs:mounts` (`MountUsage`, and the relay's `fs:mounts` for a host) reads
  `/proc/self/mountinfo` once and weighs each mount with the same `statfs` the
  chip's own reading uses, so a row and the chip can never disagree about a disk.
  The kernel's own interfaces, the memory filesystems and the per-package images
  of snaps and AppImages are left out — a mount list is a list of places to go —
  while the mount holding the pane is always offered whatever its type, so a pane
  inside a tmpfs or an AppImage still has its own row. A mount that cannot be
  weighed (a stale network handle, a device pulled out), or that this user cannot
  browse — a listing reads a directory and searches it, so `/boot/efi` is not
  offered to the user who would only get a permission error — is left out rather
  than offered, and the list is sorted by mount point. The menu itself is the app's
  (`MountMenu.vue`, opened and closed by `App.vue` — and by `Picker.vue` for the
  dialog's one pane — because it is one more surface the keyboard model has to know
  about), and it is a popover rather than a layer: a
  press elsewhere dismisses it and still lands where it was aimed. A **click**
  engages it — it takes the keyboard, the arrows and Enter pick, and a second click
  puts it away — while a **hover** only peeks: after a quarter of a second it opens
  under the pointer, follows the pointer out (with a grace across the gap, since
  the pointer has to cross from the chip to the panel), and leaves the keyboard on
  the shell. Escape dismisses either, and a pick navigates the asking pane there
  and makes it the active one. `Alt+M` is the click without a pointer: it drops the
  active pane's menu from the chip's own box, engaged, and a second press puts it
  away — the same toggle a click is — while a pane whose chip is not drawn has
  nothing to drop. The panel's header writes the key in its top-right corner, so
  the menu itself names the gesture that opened it. The row marked `current` is
  the mount the chip is showing, and each row carries what it is and where it comes
  from (`ext4 ·
  /dev/nvme0n1p2`) in the tile itself rather than in a hover text — a menu is read
  at a glance, and a tooltip would cover the rows below it. The rows are divided by
  the panel's own outline colour, so the list reads as one table rather than as a
  run of tiles. It hangs under the chip with a point aimed at it, as the host
  picker's does. The chip keeps the plain meter, with no arrow and no hover text:
  its menu is the hover text.

### Git status

- **Git is asked, not reimplemented** — one `git status --porcelain=v2 -z
  --branch` per work tree per refresh, through `MC_GIT` (default `git`), gated on
  one memoized probe that git can be run at all. A library was measured and
  rejected: `isomorphic-git` is 35–70× slower here and does not detect renames.
  Never per-row calls: porcelain answers for the whole tree at once. See the
  design note before changing this.
- **`--no-optional-locks` and `GIT_OPTIONAL_LOCKS=0` are not optional.** Without
  them a read refreshes the index in place, racing the user's own git and firing
  our own watcher for a notification about nothing. `-z` is what lets paths hold
  spaces; `maxBuffer` is raised past `execFile`'s 1 MiB, which a large status
  outgrows.
- **A row's mark is a dot on its icon** (`dotStyle`), in the status's colour —
  filled for the entry, a ring for a folder's roll-up. It costs no width, so the
  listing's columns never move. The palette lives in `lib/gitMark.ts` beside
  `fileIcon.ts`'s, because it is chosen per entry and cannot be a class; a mark
  never recolours the *name*, where green is runnable, red is a broken symlink's
  target and gold is a mark. Git's two status characters are what the colour, the
  kind and the rank are *read* from, and are not drawn.
- **A folder shows the best of what is under it.** `buildGitView` rolls up every
  ancestor at build time, so a row's mark is a `Map.get`. A deletion has a
  struck-through row of its own (below), but the roll-up is still what says so
  from the folder that holds it — and what can say anything at all about a
  deletion deeper than the folder being shown.
- **A deletion keeps its row until it is committed.** The listing *is* the
  directory, so a deleted path has no entry to draw; `deletedPaths` in
  `lib/gitMark.ts` derives one from the status instead — every *tracked* path git
  reports under the pane's directory that the listing no longer holds, plus one
  row for the shallowest missing ancestor, so deleting a whole folder leaves a
  struck-through folder row at its parent instead of nothing. The rows are built
  from git, never stored, so a commit, a restore or a restart changes them for the
  same reason; `buildRows` merges them into the listing, and `loadGit` rebuilds
  the rows only when the set of deleted paths actually changed (`syncGhostRows`,
  with the rows a mode is holding rebuilt on the way out —
  `ghostsStale`/`restoreListing`). A ghost row is `absent` (blank metadata, no
  preview or tile read), drawn with its name struck through and dim
  (`nameClass`) and the status's own dot; the hide mode covers a name there as it
  does a listing row. An untracked path is never one: nothing about it is pending.
- **A deleted row is markable, and a mark that holds one is refused by the file
  operations.** A mark on a deleted row is how the commit gesture is narrowed to
  that deletion: `Insert` and the right press take it, `pruneSelection` keeps it
  across a re-list (the row is on screen), and `Ctrl+G` then opens the commit list
  holding only the changes picked. In a listing the sweeps keep their own rule —
  `*` and `+` leave a deletion out when they mark, because a sweep there is for
  things to transfer — while `*` and `-` take the mark away, so a set made for the
  commit can always be put down; in the commit list a deletion is a target like
  any other. `refuseDeleted('marks')` refuses F5/F6/F8/Compress when a marked row
  is deleted: the whole gesture, rather than copying the present half and losing
  the rest, because a mark is a promise about what those keys act on and the
  footer and the menu count it. The cursor-scope `refuseDeleted()` is what
  `Enter`/`activateRow`, `F3`/`F4`/`Shift+F4`, rename and link-edit use. The row's
  menu is **Restore** (`R`, local only) and **Commit…** (`Ctrl+G`), and the F1
  card says so.
- **Restore is `git:restore`, and it undoes the deletion rather than writing over
  it.** Main reads the status once and restores each record from the index when
  the index still holds it — a modification that was staged and then deleted comes
  back with the staged content, and an unstaged deletion comes back as HEAD had it
  — or from HEAD on both sides when the index already says deleted (which undoes a
  staged deletion too). An unmerged path is refused: restoring is not a
  resolution. A folder row restores everything deleted under it in one gesture.
  Local only, like commit (`remoteGit` answers `ENOTSUP`); the pane re-lists onto
  the restored path, so the cursor lands on the entry that came back.
- **The commit list strikes its deletions through too.** It already kept them
  until commit as `absent` rows; `nameClass` is the one place the strike is drawn,
  for the listing, the wall and the list, so the three cannot disagree. The list's
  rows are `unread` until `hydrateCommitRows` answers, so the strike appears when a
  path is *known* gone rather than while its metadata is still being read.
- **The delete dialog tells the truth in a work tree.** `ConfirmDelete` takes the
  `git` flag captured with the targets: tracked entries stay struck through until
  committed and can be restored until then, while untracked ones cannot be undone.
  There is deliberately **no "git delete" checkbox**: F8 already *is* a git
  deletion, and `Ctrl+G` stages and commits it (`git add -A`), while `git rm`
  would refuse a modified file without `-f` and give the one dialog two meanings.
- **A wholly untracked directory is one `/`-suffixed record**, not a listing of
  its files, so a pane *inside* one has nothing of its own — `GitView.untracked`
  plus `untrackedAbove` walks the path up to the work tree's root to answer `??`
  for everything below it.
- **The pane holds the view `markRaw`** — it is replaced whole, never edited.
  `visibleRows` reads it through `markAt`, which is what re-renders the window
  when a status read lands.
- **The title bar's chip answers about the whole work tree**: HEAD (or
  `detached@<sha>`), its drift, and one count of how dirty the tree is
  (`GitView.summary`), with the non-overlapping breakdown in the chip's title. The
  count is of *entries*, not files — a wholly untracked directory is one record —
  and a clean tree shows no count at all. The footer's dot is deliberately the
  opposite: the row under the cursor.
- **The footer's right group carries the cursor row's mark too** — a dot (filled
  for the entry, a ring for a folder's roll-up, `dotStyle`) and
  `markSummary`'s short form beside it, with the full `markTitle` in its title.
  The short form is a second wording, not a clipped one; a row git says nothing
  about draws neither dot nor words.
- **`git:watch` refcounts per work tree, not per directory**, and the pane
  re-targets it only when the root changes, so walking folders does not churn
  main's watchers. The other direction is the catch: a directory write calls back
  into the git side (`noteDirectoryChanged`, from `watch.ts`), which drops that
  repository's cached answer and tells every pane watching it — that is what keeps
  the *other* pane's rows honest.
- **Commit and push are `Ctrl+G`, not a function key.** F5–F8 are the orthodox
  file-operation canon and **F9 is the menu bar** in every file manager of that
  family, so committing — a command, not a file operation — takes a chord
  (`shared/git.ts`). The gesture has two steps, both on the same key: on a
  listing it puts the work tree's changed entries on the active pane as a *commit
  list* (`CommitState`, a mode like quick cd and find), every one of them marked;
  on that list `Ctrl+G` asks for the message of what is still marked and commits
  exactly those paths (`git add -A -- <paths>` + one commit; the pane's marks
  *are* the staging set while the list is up). Escape gives the listing back. It
  keeps the pane's columns — each changed path's metadata is read on entry through
  the listing's own reader (`fs:stat-entries`), and a deletion has none, so its
  columns stay blank — and, above the header, a *step 1 of 2* instruction bar with
  the commit/back buttons and their keys, so the next step is on the pane. It
  is **local-only**: the relay has no commit/push op, so `remoteGit` answers
  `ENOTSUP` and the gesture is offered only for a local pane. The message rides
  one `-m` argv element (multi-line is fine); push runs with
  `GIT_TERMINAL_PROMPT=0` so an uncached credential fails fast with git's own
  words. Both writes go through `noteRepoWritten` (drop the cached status, notify
  watchers) so the chip and rows refresh. The list comes from `lib/commit.ts` off
  the pane's own `GitView`, so it cannot disagree with the dots — and it must
  include `GitView.untracked` as well as `GitView.files`, because git reports a
  *wholly untracked directory* as one record that the row collapse keeps out of
  `files`: the chip counts it, so a tree whose only change is a new directory
  would otherwise read as "nothing to commit". A selection already on the pane
  narrows the list to the changes it holds — a marked file is itself, a marked
  folder carries every change under it — so the marks made on the listing are the
  commit's scope; a selection with no changed entry in it is refused with the
  pane's notice (`The selection contains no changes to commit`) rather than
  opening an empty list. A commit that lands **spends that scope**: the listing
  comes back unmarked (`leaveCommit`, then `clearSelection`), so a gold band cannot
  linger over an entry whose question has just been answered; leaving the list with
  Escape, or failing to commit, keeps the marks. The list's marks are the staging
  set, so `F5`/`F6`/`F8` and the row menu's copy/move/delete are refused there
  rather than acting on it, and the row menu offers Commit/Mark/View instead. The
  pane's preview strip stays functional in the list (`previewTarget` only stands
  down for a row whose path is gone), so a changed image, clip, PDF or model still
  previews while the selection is made. The list keeps the pane's **view mode**
  too: `Alt+T` draws it as the thumbnail wall like any other rows — a changed
  picture from its own file, a deletion as its icon (`isTileReadable` refuses an
  `absent` entry) — and turns it back.
- **The message field starts with a derived default from the *marked paths*, never
  the calendar** (`defaultCommitMessage` in `lib/commit.ts`): a lone added entry is
  *named* — a directory as its contents glob (`2026-11/* added`), a file as itself
  (`notes.md added`) — and anything else is *counted* by kind with zero kinds left
  out, led by the folder the changes share when there is one (`2026-11/ 3 added, 1
  modified`). It opens selected, so typing replaces it, and **Enter starts a line
  while Shift+Enter commits** — a plain textarea's keys with the commit on the
  chord, since composing is the common case and firing is deliberate. A bare Enter
  while the whole prefilled message is still selected appends *after* it rather than
  wiping it, and Enter on a focused button stays the button's, so Enter on Cancel
  still cancels. Added is `A`/`?`, deleted `D`, everything else modified. The
  dialog lists nothing: the entries are on the pane behind it, where they were
  marked.

### Marks, the right button, and the context menu

- **A mark is a gold band across the row, and nothing else changes.** `bg-marked`
  (`#625018`), hand-picked, not mixed. When the cursor coincides, the cursor's band
  stays and the mark is *added* (`row-mark`), so "row I am on" and "row I marked"
  stay tellable apart.
- **The marked-and-cursored row** is drawn by `row-mark` in `styles/mark.css`
  (gold weave + `box-shadow` frame); the weave's band is `transparent` so it lands
  on the inactive grey, and the weave yields to `flash-row` (both want
  `background-image`).
- **`+` and `-` mark a group by mask.** `src/shared/selectMask.ts` compiles a shell
  pattern (`*`, `?`, `[abc]`, everything else literal) into one name matcher, and
  the pane runs it over `allRows` (the marks' own source, so a search filter never
  hides a mark from a transfer). The dialog (`SelectGroup.vue`) carries **Files
  only** — on, because `*` leaves folders for the hand — and **Case sensitive** —
  on, as the filesystem is — and remembers both with the mask for the session. The
  gesture leaves the cursor alone. The keys are claimed only with an empty command
  line, and the row menu carries *Select group…* / *Unselect group…*.
- **A right click toggles the mark on the release; a right drag paints one across
  the rows it sweeps; a right press held opens the menu.** None moves the cursor.
  Told apart by time and pointer behaviour (`HOLD_SLOP_PX`, `HOLD_MENU_MS` 450ms,
  `HOLD_HINT_MS` 150ms ring), not a modifier. The mark is decided from the row as
  pressed (so a marked row unmarks) and a sweep *paints* one answer rather than
  toggling. A hold is abandoned on window blur. `Ctrl+right-click` asks for the
  menu outright.
- **The menu is the app's; the pane only asks for it.** `FilePanel` emits
  `context-menu` with the row's *path*; the app owns `PaneContextMenu.vue` /
  `lib/paneMenu.ts`. Opening it puts the cursor on the row; entries are captured at
  open; **opening the row is deliberately not an item**. `F2` (free of the
  terminal programs' keys, where `F10` is not) and the `Menu` key anchor from
  `cursorMenuAnchor`. The menu holds the keyboard by holding *focus*, so focus must
  wait until placement is in the DOM (a hidden element cannot be focused), and
  `ownsKey` drops any foreign key. **Every item writes the key that runs it**, in
  that same right-hand column, and those keys stay live while the menu is up
  (`shortcutMatches` in `lib/paneMenu.ts`, read off `paneMenuItems` before anything
  is dropped): `F5` there is the copy on the menu's row, and the items no gesture of
  its own reaches — the `.mchide` writes and the quick cd bookmarks — carry a
  letter the menu assigns (`H`/`U` and `A`/`R`). The window-sized backdrop is the
  dismissal and carries `@contextmenu.prevent`. No menu on the `..` row or the empty
  space below.
- **An item that takes a set takes the marks.** Copy, Move, Delete and the two
  `.mchide` items read the pane's `selectionTargets` — the marked rows, or the row
  the menu was opened on when none are marked — and their labels carry the count
  (`Copy 3 items to the other pane…`, `Hide 3 items (add to .mchide)`), so the menu
  says what it will take before it is picked. View, Edit, the full-screen mode,
  Rename and the mark stay about the row itself. The header still names the row.

### Files

- **A file the user can run is named in green** — `isRunnable` needs both an exec
  bit and a name the icon table has not recognized as data, except that an
  interpreted script's name (`SCRIPT_EXTENSIONS`: `.mjs`, `.py`, …) is source the
  exec bit turns into a program. The color goes on the name span (`nameClass`);
  `text-selected` overrides it on the cursor-over-mark row.
- **A broken symlink's target is red** — `kind` is `symlink` only when `stat`
  through the link failed; only the target span takes the color.
- **A symlink is retargeted, never written through.** `Shift+F4` puts an input on
  the row's `→ target` span (`state.relinking`), seeded with the raw `readlink`
  text — relative stays relative, a dangling target is allowed, nothing is trimmed
  or resolved there. Enter is `fs:relink`, which replaces the link atomically (a
  temp symlink in the link's own directory, renamed over it), so a failure leaves
  the old link and there is never a moment with none. It is offered for anything
  with `isSymlink` — a link to a folder is a `directory` row and a broken one is a
  `symlink` row — while F4 keeps its usual meaning of editing the file behind the
  link, and the row menu names its View/Edit items "View target"/"Edit target"
  there. On a row that is not a link the pane says so in its notice; the menu
  cannot shadow the chord (Shift is otherwise allowed to be ignored there), and
  the exact shifted item is tried before its bare key. Never route it through
  `fs:write`: a write follows the link and would edit the target file.
- **A runnable file is run on `Enter`, in the panes' own shell.** `shouldExecute`
  is the green rule less a `.desktop`; `runInShell` types the quoted path and
  submits it, so it echoes and reaches history. The run ends on `shell.idle`. A
  busy shell refuses a second command.
- **A command that holds the shell holds the terminal.** One rule
  (`useWorkspace.ts`): a program still running gets the whole terminal, and the
  panes come back when it ends. A row's run raises it at once; a line typed at the
  prompt raises it from the command settle (`COMMAND_SETTLE_MS`, 150ms, the same
  read that asks whether it is already over) and only if the shell is still busy,
  so `cd` and `ls` never blink the layout. A Ctrl+O the app did not
  make itself (`terminalTaken`) is the user's floor: the end of the command leaves
  the terminal where they put it, and a submission is what starts the flags over —
  a Ctrl+O *between* commands does not stand against the next one.
- **`Space` on a folder adds up what it holds.** A listing knows a file's size
  but not a folder's, so the row's size column is blank until the gesture asks:
  `fs:dir-size` walks the tree in main and the pane keeps the answer by path
  (`state.dirSizes`). The walk does not follow symlinks (a link back up its own
  tree would be endless; a link counts as the link it is, as `du` counts it), and
  an unreadable entry is skipped rather than failing the whole answer. The walk
  is started, not awaited: the cursor steps to the next row at once, so holding
  `Space` sizes a column of folders, and the row counts up live as subdirectories
  are traversed — `fs:dir-size-progress` carries the running total, throttled in
  main to one report per 100ms and matched by the folder's path, and `…` is shown
  only until a walk has accounted for its first byte. A size belongs to the
  listing it was asked from — navigating away clears the map and bumps a run
  counter, so a walk for the folder left behind cannot land in the new rows, and
  progress for it is ignored for the same reason. A walk that is still going
  shows a 2px bar sliding along the size cell's bottom edge (`styles/size.css`),
  clipped to the cell so it never widens it or shows beside it — the columns
  never shift while a walk runs, the same rule the git dot follows. The bar is
  not shown from the first moment: it appears only after a walk has run for about
  a third of a second (`SIZE_BAR_DELAY_MS`, `state.sizeSlow`), because a folder of
  a few files is walked faster than the eye catches and a bar that blinked for it
  would say nothing useful. `sizeSlow` is kept apart from `sizing` — the walk
  itself — so the delay is a display matter and not a second guess at when the
  walk began. Space on the `..` row sizes every folder in the listing at once
  and leaves the cursor where it is, since there is no row below that the gesture
  could mean; `Shift+Space` there orders the listing by size descending while it
  walks, and `navigateTo` puts back the sort the gesture found when the pane
  leaves that directory. The work is shaped for the fs thread pool rather than
  for fan-out: main keeps a batch of `SIZE_STAT_BATCH` (12) `lstat`s in flight per
  walk, so a single folder's stats are not one wait after another, while the pane
  allows only `SIZE_WALK_LIMIT` (2) walks at a time and queues the rest — enough to
  saturate the pool, not enough to flood it, and the rows then fill in the order
  they were asked instead of all crawling at once. While a recalculation waits in that
  queue, a folder that already had a size keeps showing it dimmed (`sizeStale`),
  so an old total is never mistaken for a fresh one; the dim goes the moment the
  walk starts and its running total takes the column. `Escape` stops every walk
  in the app (`stopAllSizeWalks`): the queue is dropped by bumping an epoch, main
  is told by `fs:dir-size-cancel` and gives up at its next batch, and each pane
  restores the size the row showed before the walk (or blanks it), so a partial
  sum is never left looking like a total. A size *sort* respects these totals and
  keeps up with them: `sizeFor` orders a folder by its walked size when it has one
  — what the row shows — and by its metadata size otherwise, and a sort by size is
  re-run live as totals land, pinned to the animation frame: a report that lands
  between two paints is folded into the one sort drawn before the next, so the
  order follows the count-up at the display's rate without sorting more than once
  per frame. The cursor is kept on the entry it was on across each
  re-order (`applyFilter`), so the rows move around the cursor. `Space` only
  reaches this when there is no clip to play, and otherwise stays the shell's own
  space. **A size is drawn in a colour read from how big it is** (`sizeColor`,
  `lib/format.ts`): plain `text-fg` up to 1 MiB, then a log-scale ramp from amber to
  red as it grows toward 1 TiB, so the big files stand out on the eye's scan. A
  stale folder total keeps the plain dim and takes no heat; the footer's cursor
  size takes the same colour as the row.

- **`F7` makes a directory in the pane being browsed.** `fs:mkdir` resolves the
  name against that pane (absolute, or relative, as the transfer dialogs do) and
  is deliberately *not* recursive, so an existing name is an `EEXIST` the pane
  reports rather than a silent success; the new folder does not sweep, because
  every pane showing the directory is told the change is the app's own.

- **`Alt+?` finds files on the machine the tree is on, and the results are the
  active pane.** A local search is `fs:find` in main (`src/main/find.ts`); a
  remote one is `find:run` in the relay (`relay/find.go`), streamed back as
  `find:hit` batches and stopped by id — one request and a host walk, not a
  listing per directory over the link. Both walks read entries through the
  listing's own reader (`src/main/entry.ts` / the relay's `readEntry`), so a
  symlinked folder is matched but never descended, the hide mode is not applied,
  and a found row means what a listed row means. The dialog (`FindFile.vue`) asks
  only the question; `state.find` puts the matches in the pane's rows (the title
  spells the whole search: mask, content, options and root — the root prefixed by
  the pane's host when it is remote, `in laci@monda:/home/laci`, because find mode
  hides the title's host chip), and
  `findParent`/`findDir` carry the listing a row came from and the folder it sits
  in, so Enter reveals with `navigateTo(dir, path)` — never a path rebuilt by
  cutting a string. Escape stops a running walk and then gives the listing back;
  `Ctrl+R` re-runs the same search; sorting, marks, F3/F4 and the transfers work
  on the rows as they do on a listing. Results start in **discovery order** —
  `FindState.ordered` is false, so a batch is appended as the walk finds it rather
  than re-ordered under the cursor — and the first header click gives them an
  order (ascending, then the usual toggle), after which later batches are folded
  in by that column; no header claims a sort until one is chosen. The listing's
  own sort is stashed with its rows, so the results' order does not follow the
  listing back. The dialog's
  options are reached with mc's Alt mnemonics, the letter underlined (`Alt+P`
  shell patterns, `Alt+C` case sensitive, `Alt+R` find recursively); the arrows
  step through every control — the three fields, the three checkboxes, then Close
  and Find — wrapping at the ends, so no control needs Tab. This is also what
  keeps `Alt+C` for Case rather than quick cd while the dialog is open. Find and
  Close carry no mnemonic: Enter and Escape are already what they do. A search has
  no total to fill a bar with —
  the tree is walked rather than counted first — so its progress is the counters
  the host reports (`find:progress`, throttled to `FIND_PROGRESS_MS` in main and
  `findProgressMS` in the relay: directories listed, files looked at, matches
  found, and the folder the walk is in) plus a mark that it is still moving. That
  is one status row above the listing (`styles/find-progress.css`): a spinner,
  the match count, the folder being walked, the directory/file counters and the
  elapsed time, with a band travelling along the row's bottom edge. The title says
  nothing while the walk runs and carries the final count once it ends. The
  relay's `relayVersion` and `RELAY_VERSION` move together, and the bundled relay
  is rebuilt with them (they are at 32 now). Reasoning in
  [`docs/design.md`](docs/design.md), "Find file is a host-side walk, and its
  results are the pane".

- **The status bar names an entry's owner, as `user:group` beside its mode.**
  `DirEntry.owner`/`group` are the names the ids are spelled with, resolved in
  `src/main/identity.ts` from `/etc/passwd` and `/etc/group` — read once and kept,
  so a listing of thousands pays a handful of map gets — and by the relay on the
  far side for a remote, whose ids mean what *that* host's tables say. An id
  nothing names reads as its own number rather than costing a `getent` spawn on
  the listing's hot path. Both are null where there is no identity to show (an
  archive's entries are not files of any filesystem; a quick cd bookmark is a
  path), and the footer draws no span at all for those — never an empty one. They
  are also two column types, `User` and `Group`, which a pane does not start with:
  the footer already answers for the cursor's row, and a column is for the
  directory where ownership *is* the question. Either leads its width like the name
  does, since a name reads from its start, and both sort through the listing's
  collator — `alice` before `bob`, not by id.

- **The status bar wraps rather than overlapping, and the pane decides when.** Its
  words are two groups — the listing's count and any player that is up, and the
  cursor row's description — on one wrapping line inside the strip: a pane too
  narrow for both drops the description to a second line, and the strip grows to
  hold it (its height is a `min-height`, so the preview's 24→72 growth still
  animates). Mode, owner and date are always drawn: wrapping is what answers a
  tight pane, never a window breakpoint, which measures the window and hides them
  in a narrow pane of a wide one.

### Transfers: a progress dialog, and a pill when backgrounded

- **A `*` in the destination names each entry, rather than being a name.**
  `shared/destination.ts` holds the rule for the app (`fs:copy`/`fs:move` and
  `runCrossTransfer`) and `relay/fs.go` its copy for a host: a `*` in the
  destination's *last* component is the source entry's own name, so `*.backup`
  copies `report.pdf` to `report.pdf.backup` and renames a whole marked set in one
  gesture. The destination is then the folder the mask sits in (made if missing,
  as any named folder is), and only the last component is read — a `*` in a parent
  directory is literal — while a trailing separator still asks for a folder by
  name. A packed tree is rooted at the mask's answer, so the stream survives it.
  The rule moved `RELAY_VERSION` with it, since it changes what `fs:copy`/`fs:move`
  take.
- **A copy, move or delete keeps its dialog, showing how far it has got, rather
  than closing at once.** `F5`/`F6`/`F8` stage `ConfirmTransfer`/`ConfirmDelete` as
  before; confirming one starts a *task* in `useTransfers` and swaps the form for
  `TransferDialog`, the operation continued (a delete has no destination, so its
  tooltip leaves `To` off). `fs:copy`/`fs:move`/`fs:delete` report as
  `TransferProgress` against the id the task carries (throttled in main to
  `TRANSFER_REPORT_MS`, one per frame): the bytes written — removed, for a delete —
  the files finished out of the whole (`measureCopy` counts them), and the entry now
  in flight, named by its path under the one being handled (`copyCurrent`), so a
  folder shows `photos/img_0421.jpg`, not only `photos`. A report carries the
  files that started since the last one (`started`) and the files in flight now
  (`inFlight`) — one for a walk, up to `CROSS_CONCURRENCY` for a copy between two
  hosts — and `useTransfers` folds them into the task's `fileRows` log: a file's
  own bar is appended as it starts, not only the one that happened to be in flight
  when the throttled report went out. The dialog draws the **whole job at the
  top**: a `Total` bar for `copied`/`total`, a *readout* rather than a bare strip,
  with its file count at one end and its bytes at the other (`12 of 340 files` …
  `1.2 GB of 4.0 GB`) and its percent outside — and the **ETA folded into it**,
  under that percent (`ETA 0:43`), so the job's clock has no bar of its own. Until
  the source has been weighed the row is not drawn at all, because a Total of zero
  would read as a job with nothing in it; the weighing phase takes its place. It is
  the ghost: the files the walk has found so far as rows — real paths and sizes,
  with no fill claimed, since none is copied yet — under how many it has found
  (main's `fs:measure-progress`: one
  tally per transfer from `measureCopy`, throttled by `measureReporter`; a relayed
  source is weighed in one request and reports none). Before a file is found the
  rows are pulsing shapes. The weighing phase wears the `Total` row's shape: a
  `Found` label, a readout bar carrying the files it has found at one end and their
  bytes at the other, and the walk's pace at its right (`107,056` over `files/s`) —
  the measuring counterpart of the copy's percentage and ETA. The band travels in
  `warning` orange, vivid at `warning/70`: measuring is its own phase, and the copy's
  blue is not used before it starts. The header's top right names the two steps —
  `1 Measure` and `2 Copy` (the mode's own verb: Move, Extract, Compress, Delete) —
  the active one tinted in its phase's colour, orange for measuring and blue for
  writing, the other dimmed. The two are separate chips with a neutral arrow between
  them, and one highlight pill hugs the active chip — measured from the chip itself,
  so it resizes as it travels — sliding beneath the arrow from the measuring chip to
  the writing one while its colour turns from the measuring orange to the copy blue
  (its left, width and fill share a 400 ms ease-out transition), the chips' borders
  and text brightening with it. The
  step is read
  from whether the total is known, so an error during measuring leaves step 1
  current. The rows below are an accumulating log of the
  files found — `MeasureProgress.found` carries those since the last report
  (`MEASURE_FOUND_MAX` caps one report) and `useTransfers` appends them like the copy
  log's — inside the same `max-h-52` scroll container, following the newest unless
  the pointer scrolled back. They are chips (the shipped presentation) on a faint
  `warning/10` tint, well below the band's strength. The ghost's row presentation is
  being
  compared in the running app, so a development chord cycles it — claimed in
  `App.vue` once, only while a transfer dialog is in front — and the dialog flashes
  the choice:
  `Ctrl+Shift+M` steps the ghost rows through `chips` (soft `surface-2` rows), `outline`
  (outlined rows, no track), `rail` (a plain list, newest railed in the measuring
  orange) and `filled` (the original thick empty bars). Below it, the individual
  files are a container of stacked entries, each
  the row itself as a thick bar with the path and size written on it, on a
  near-invisible track with a quiet blue history and a brighter in-flight row,
  appended as the files start and scrolled to the newest (a reader who scrolled
  back keeps their place while the job appends under them). Its counts are grouped
  with thousands separators (`34,567 of 1,858,123 files`), and so are the skipped and
  failed notes. The log is left out
  when the job is one file — its row would be the Total bar twice — and for a
  delete, where each unlink is one step. A row whose size the
  reporter never had (a compression entry) slides
  while it is in flight; a finished row is whole. The container keeps the newest
  `TRANSFER_ROW_LIMIT` rows, because a tree can name hundreds of thousands of files
  and the log is a window onto the stream rather than a record of it. The bars are
  squared off (`rounded-xs`), not pills. The `Total` fill is drawn by
  `useProgressFill` (a
  CSS variable per frame), which creeps between reports at the observed rate
  instead of stepping by a chunk; a row's own fill steps with the reports behind a
  short linear transition, and the pane's row/tile copy bar uses the same
  composable.
- **`fs.cp` cannot report progress, so main walks the tree itself**
  (`copyTree`/`deleteTree`/`measureCopy` in `ipc/fs.ts`): a copy recreates a link,
  streams a file (byte-counted from its `data`), and makes a folder, fills it and
  only then gives it its mode; a delete empties a folder child by child and removes
  it, unlinking a file at once. `fs:copy`/`fs:delete` weigh the sources first so
  the bar is determinate, and a cross-device `fs:move` collects the entries a
  rename cannot cross a filesystem for (`EXDEV`), weighs them as a group, and only
  then copies them — so the bar is determinate from the first file and the `File`
  bar works, exactly as a copy's. A move within one filesystem is only renames and
  has nothing to report. A relay answers a transfer in one piece, so a remote one
  is indeterminate and has no Cancel (`TransferTask.cancellable`).
- **Stopping takes the half-written entry back — or, for a delete, stops where it
  is — and says so at once.** `fs:transfer-cancel` flags the task and aborts its
  file's stream (`AbortController`); main removes the entry a copy was part way
  through and answers `EABORTED` (a delete cannot take back what it already
  removed, so it simply stops). The pane does *not* paint that as a notice — the
  dialog that asked to stop says so itself — and the dialog shows `Cancelling…` and
  disables the button the moment the key or click lands (`stopRequested`), not when
  main answers: the abort is a round trip, and a dialog that sat still until it
  returned would read as a key that did not register.
- **A name collision is a question, not a failure.** `copyTree`/`moveEntry` in
  `ipc/fs.ts` do not clobber and no longer fail on `EEXIST`: they hold the transfer
  on `askConflict`, which sends `fs:transfer-conflict` and waits for the dialog's
  answer. `ConflictDialog.vue` offers **Overwrite / Overwrite All / Skip / Skip
  All / Cancel** (a folder says **Merge** instead of Overwrite) — the set mc,
  Total Commander and Double Commander share — with the `…All` forms remembered
  per kind in `TransferControl.decisions`, and `cancel` stopping the transfer as
  `Esc` does. A collision with no window to ask falls back to skipping rather
  than clobbering. The dialog is drawn over the progress one (`z-[60]`), so it is
  the thing in front rather than a notice hidden under the backdrop, and the arrows
  move between its buttons (wrapping, `Home`/`End` to the ends) — `Skip` holding
  the focus, so a stray `Enter` replaces nothing.
- **What was skipped or failed is said in the dialog.** `CopyOutcome.skipped` and
  the per-entry failures ride back on `TransferOutcome`, and `TransferDialog`
  prints `N skipped` / `N failed` and the first failure's message beneath the bars,
  so nothing hides behind the dark backdrop the way the old pane notice did.
- **The dialog is also the job's clock, and its clock is the Total bar.** The
  estimate is a reading of the Total row, not a bar of its own: the time left sits
  under its percent, **labelled** (`ETA 0:43`, not a bare number or a percentage:
  a share of an estimate says little, and an unlabelled duration is not
  self-evident), and below the bar one line carries the other two readings
  (`Elapsed 0:12 · 4.2 MB/s`). The speed is read from a window that grows with the
  job — five seconds at the start, then a third of the copy's elapsed time, capped
  at a minute (`RATE_MIN_WINDOW_MS`/`RATE_MAX_WINDOW_MS`) — because a fixed short
  window never settles on a tree of mixed files while a lifetime average would stop
  noticing a real slowdown. The window starts at the first byte, so the weighing
  does not dilute it, and the copy-only lifetime average is the fallback until the
  window spans `RATE_MIN_SPAN_MS`. The ETA is then **quantized for reading**
  (`formatEta`): 5 s steps under a minute, 15 s under ten, a whole minute above, so
  second-level noise never shows as a jumping number. The tick is what keeps the
  clock moving between progress reports, which arrive only when main has something
  new to say.
- **`Background` parks the dialog as a pill beside the window buttons**, and so
  does `Ctrl+B` (`TRANSFER_BACKGROUND_KEY`, `shared/transfer.ts` — the key is
  spelled once and shown as a chip on the button). `Escape` is the close of every
  dialog and this one is no exception: a *finished* transfer it dismisses, and a
  running one it stops — a job whose dialog is gone has nowhere left to be shown —
  except one that cannot be interrupted (a relay answers a copy in one piece),
  which it parks. The `Cancel` button carries that stop, `Esc`
  (`TRANSFER_CLOSE_KEY`), and it takes back the half-written entry. The dialog's
  card and the pill carry the same `view-transition-name`, and the swap runs in
  `withViewTransition`, so the browser flies the one box to the other —
  the `TitleBar`'s `tasks` slot is where the pill lands. A pill is an icon, the
  entry's own name (or `N items` for a set) while the job runs, the percent and a
  small meter — a percent with nothing to attach it to says only that something
  is moving. Its tooltip carries the whole story (`transferTooltip`): the phrase,
  `From:` the entry's own path for a single one (the pane it was taken from when
  there are many), and `To:` the resolved destination once main has answered (the
  named one before that) — each side naming its host, since the two panes can be
  on different machines.
  Clicking a pill restores the dialog the same way — and so does the keyboard:
  `Ctrl+B` (`TRANSFER_PILLS_KEY`) jumps to the pills (the first takes focus), the
  arrows move between them and `Enter` restores the focused one, with `Escape`
  coming back to the panes. The dialog is up from the moment the operation starts
  and gone the moment it is over — nothing lingers, so even an instant delete shows
  it only for as long as it took; a failure is the one thing that waits for Close.
- **A transfer is the window's, not a pane's.** The task store is app-level, so a
  tab switch or a navigation in either pane does not take the progress with it.

### Two panes, two hosts

- **A pane's target is the pane's, not the tab's.** A workspace's `target`/`api`
  are the tab's host — the shell's — and nothing may read them and assume they are
  the pane's. `PaneController.api` is that pane's, and every local-only rule (the
  media displays, audio, commit, hide) asks it: a local tab can hold a remote
  pane, and the other way round.
- **Alt+H (or the title bar's host chip) re-points a pane, and the pane is
  rebuilt.** `Workspace.setPaneTarget` stops the pane's own `effectScope` — whose
  `onScopeDispose` unwatches the directory and the work tree, cancels a find and
  stops the size walks — and builds a fresh pane on the new target's API. Do not
  "retarget" a live pane instead: its watchers and its git subscription are the
  old connection's, and `useDirectory` captures its `api` at setup. `FilePanel` is
  keyed by the pane's target id as well as its side so the old pane's view state
  does not follow the new listing.
- **The shell never moves.** `runInShell` is per side and refuses a file on
  another host in the pane's notice; the panel → shell push only happens from a
  pane whose target is the tab's, and a `cd` at the prompt moves that pane (the
  active one when it is on the host, else the other). `Alt+O` across hosts is
  refused for the same reason: a path only means a place on the host it is on.
- **Each pane subscribes to its own connection's status.** A drop paints and
  re-lists that pane only; the old workspace-wide subscription would have painted
  a local pane's title for a remote pane's outage.
- **`FilePanel` provides its own pane's `TargetApi`** to its subtree (the wall,
  the models, the footer), because the app-wide provider is the *active pane's*:
  the viewer, the find dialog and the status bar act where the keyboard is.

### A copy between two hosts

- **It is the app that walks it** (`runCrossTransfer`, `main/crossTransfer.ts`):
  neither end sees the other's filesystem, so no host can be handed both paths.
  The source is read through its own target and the destination written through
  the other's, 8 MiB at a time — the relay's `maxChunkBytes`, the largest one
  request can carry. The door is `window.mc.fs.crossCopy`/`crossMove`,
  never a pane's API: a target-scoped API can only speak for its own host.
- **The source is weighed on its own side, in one request.** `fs:measure` walks
  the tree on the host (`filepath.WalkDir`) and answers bytes and file count; the
  app used to walk it over the link, a directory per round trip, which is a
  `.vscode-server` measuring for half an hour. A local source measures itself.
  The walk still counts what the copy writes: a link is a link and weighs
  nothing, a special file is not copied.
- **Several entries are in flight at once** (`CROSS_CONCURRENCY`, 8). Every file
  is a round trip on the source's side, so a tree of small files is the link's
  latency times the file count; eight at a time divides it by eight. A folder's
  own work — collision, make, the two directory reads — takes a slot and gives it
  back before its children run, so a deep tree cannot hold the pool while it
  waits for itself. A folder waits for *every* child (`allSettled`) before it
  reports, so a failure is never reported against a tree still being written.
  Every file in flight is a row of its own in the dialog's log and shows its own
  bytes; the Total bar counts them all.
- **The relay grew only what the transfers need** (`relay/transfer.go`,
  `relay/pack.go`, `relay/unpack.go`): `fs:stat`, `fs:readdir` (a folder's
  children *with* their metadata — one round trip per folder, not per entry),
  `fs:measure`, `fs:manifest`, `fs:mkdirPath`, `fs:readChunk`, `fs:writeChunk`,
  `fs:chmod`, `fs:symlink`, `fs:readlink`, `fs:removePath`, `fs:pack`,
  `fs:packCancel`, `fs:unpackBegin`, `fs:unpackChunk`, `fs:unpackEnd`,
  `fs:unpackCancel`. `fs:readdir` is not `fs:list`: a
  listing also reads the work tree's git status and the disk meter, which a tree
  walk must not pay for once per folder. `fs:readChunk` is a BLOB answer and
  `fs:writeChunk` a BLOB request — both sets in `main/relay/client.ts` must name
  them, or the bytes are silently not sent. `RELAY_VERSION` moves with the ops,
  and `npm run build:relay` rebuilds the bundled binary.
- **A relayed source and a local destination is one stream.** `fs:pack` has the
  source's host tar and gzip the tree and answer it as a *stream* — many BLOB
  frames, then the response that closes them (`RelayClient.requestStream`) — and
  main writes the entries here (`TarReader`, `extractTarStream`), asking the same
  per-name collision dialog and feeding the same progress. That is the case the
  walk cannot win: one round trip per file becomes `compressed bytes / 1 MiB`.
  - The archive is ours on both ends, so it is fixed: GNU tar (`L`/`K` for long
    names, no PAX) inside gzip. Symlinks travel as symlinks; special files are
    not packed. A folder whose merge is declined skips its whole subtree.
  - `fs:pack` is the one *streaming* answer: the client keeps its pending open
    across the BLOB frames (`Pending.onBlob`) and resolves on the response. Do
    not fold it back into the one-blob path, and do not block the frame pump on
    the consumer — the relay's ptys and watches share that connection.
  - `fs:packCancel` is how a stopped transfer stops the host reading a stream
    nobody wants. The chunks are buffered in a `PassThrough`, consumed at disk
    speed; a flow-controlled window is not implemented (it would need acks), so
    a very slow destination can hold the compressed stream in memory.
  - The relay gathers the pipe's small writes into a full frame before sending,
    so a tree is one frame per megabyte rather than one per gzip write.
- **A local source and a relayed destination is the mirror.** The app walks the
  local tree and makes the gzipped tar *as it sends it* (`streamLocalTree`: our
  own tar writer, `createGzip`, and a sink that awaits each `fs:unpackChunk`),
  while the host extracts the chunks as they land (`fs:unpackBegin` /
  `fs:unpackChunk` / `fs:unpackEnd`). No archive is written on either side: the
  host's extractor pulls a chunk, the sink sends it, and only then does the
  packer read the next file — so the walk's progress *is* the transfer's, and a
  slow destination pauses a fast source instead of filling a disk with a tar.
  - The tar is ours on both ends too: GNU long names (`L`/`K`), modes, mtimes and
    symlinks, gzip at **level 4** — about twice the speed of the default 6 for a
    few per cent more bytes, which matters because each direction compresses on a
    *different* machine (the local pack here, the relay's pack on the host). The
    relay's extractor and `src/main/tar.ts` read the same format, so there is one,
    not two.
  - The session is keyed by the transfer id. `fs:unpackCancel` closes its pipe so
    a stopped transfer stops extracting, and `stopUnpacksFor` gives up a
    connection's sessions when the link goes.
  - **A decided collision costs nothing.** `askConflictWith` checks the "…All"
    decisions, but the two `lstat`s that feed its dialog are the expensive half —
    one of them is a round trip when that end is a relay — so the transfer's `ask`
    takes a decision *before* asking for the stats. Without that, an "Overwrite
    All" answer still paid a round trip per entry.
  - **A stream cannot stop to ask**, so every collision is settled first:
    `fs:manifest` lists what is at `<base>/<name>` (one request) and
    `planLocalCopy` asks about each name the source will land on, building the
    include list. The `…All` answers are the same `TransferControl.decisions`, so
    a merge is one question, not thousands.
  - The extractor replaces and merges — the user already decided — and
    `fs:unpackEnd` reports what it could not write. It refuses absolute names and
    `..`, so a hostile archive cannot leave the folder it is unpacked into.
  - A single entry copied to a *new name* (the F5/F6 rename case) keeps the
    walked copy: the archive is rooted at the source's own basename.
- **The collision, progress and stop machinery is the same one.** A cross
  transfer registers its `TransferControl` under the task id, so the conflict
  dialog, the two bars and `Esc` reach it; it is always cancellable, because
  the app is in the loop rather than a relay answering in one piece.
- **A cross-host move is copy-then-remove**, and an entry that hit a collision
  (its skip count moved) is left on the source: a merge that left a child behind
  did not put the whole folder on the other side. The destination pane's
  directory is what a relative destination resolves against, since that is the
  host the typed name has to mean something on.

### Archives

- **A place inside an archive is one path string, `<archive>\0<inner>`.** NUL cannot
  occur in a POSIX path or an archive entry name, so a location stays a single
  string and everything path-keyed (marks, the cursor anchor, the watcher's match,
  the size map) keeps working by equality. Never hand the NUL form to a syscall or
  the user — `archiveDisplay` is the readable split. `src/shared/archive.ts` owns the
  model; `src/main/archive.ts` is the reader; `ipc/fs.ts` branches on
  `isArchivePath`.
- **Entering is asked of 7z, probed once** (`fs:can-archive`, `MC_7Z`). False with
  no 7z means Enter on a `.zip` opens it with the system, as before. A `.tar.gz` is
  a wrapper: the tar inside it is listed/read through a pipe (`run7zPipe`), never
  written to disk. A name is passed to 7z in both spellings (`name`, `./name`) so a
  `.`-rooted tar reads too. bzip2 and xz name their single member **nowhere** —
  7z's plain listing calls it after the archive itself (`real.tar.bz2` →
  `real.tar`) — so the member is given that inferred name (`wrapperMemberName`)
  before the chain, which is what lets a `.tar.bz2`/`.tar.xz` list its contents
  (and a single-file `.bz2` list its one member instead of nothing).
- **An archive is entered only from a `file` entry** whose name is in the enterable
  list, so a *directory* named `foo.zip` is just a directory. The pane title draws
  the archive's own name **in the archive hue** (the gold its icon uses; no icon,
  no underline; `archiveDisplay`), which is what tells "inside `foo.zip`" from
  "inside a folder named `foo.zip`".
- **Read-only in place, but its entries can be taken out and a selection can be
  packed into a new one.** Writes *into* an archive (save/delete/rename/mkdir/copy
  in) are refused in main (`ENOTSUP`) and guarded in the pane, because every update
  7z offers is a whole-archive rewrite — it writes `<archive>.tmp` and renames — so
  renaming one entry in a 4 GB archive costs a 4 GB copy and 4 GB of free space
  (measured, and the same for Info-ZIP `zip`). Taking entries *out* is extraction,
  and making a new archive from a selection is compression; neither edits one that
  exists. A video inside an archive is not previewable (the `mc-media` stream serves
  a real file); git is not asked, no watcher is opened; the terminal is **disabled**
  while the pane is inside an archive (`archiveMode` → `TerminalPane`'s `disabled`:
  the prompt is kept under a light scrim with a centred note, `disableStdin`, focus
  to the panes), and the path pastes are skipped.
- **Extraction is `F5` inside an archive, and `Extract all…` on an archive file's
  row outside it.** The gesture takes what F5 always takes — the marks, or the
  cursor's row — and the destination is the *folder* they land in, never a new name.
  Inside the archive it starts at **the other pane's directory**, because that is
  where every other F5 puts things and it is the folder the user was already
  working in; when the other pane cannot receive it (a path on another host, or a
  pane inside another archive) the fallback is **the archive's own name without its
  extension, beside it** (`pkg.zip` → `pkg`, `pkg.tar.gz` → `pkg`;
  `defaultExtractDir` in `shared/archive.ts`). `Extract all…` — the whole archive,
  asked from its own row — always offers that archive-name folder, as every unpack
  dialog does. The folder is made if it is not there, and entries keep their paths
  **relative to the folder they come from**, so a file picked inside `docs` lands
  in the destination itself (`<dest>/a.md`), not in a `docs` folder re-made there;
  picking the folder `docs` at the archive root lands it as `<dest>/docs/…`. 7z
  cannot drop a prefix, so an extraction with one to drop goes through a staging
  folder of the destination's own filesystem and each top-level entry is renamed
  into place afterwards (`fs:extract`). The whole-archive door asks with
  `names: []`, which `planExtraction` expands to the archive's root entries. A
  **relative** destination is read from the archive's own place, the way the
  pane's `..` is: `..` is the folder holding the archive, `../x` its sibling, and a
  name that would land on the archive file itself (which is not a folder) means a
  folder beside it (`resolveExtractDestination` in `main/ipc/fs.ts`). It is
  local-only — the relay has no 7z — so neither door is offered on a pane that is
  not local.
- **Every collision is asked before 7z starts.** An extraction cannot be held open
  for a question the way a copy is, and 7z has no per-name answer, so `fs:extract`
  reads the plan (`planExtraction`: sizes, file count and the top-level entries) and
  puts each existing name to the same `ConflictDialog`, with `…All` decisions carried
  by the shared `TransferControl`. A folder onto a folder merges; anything else is
  replaced, and a target of the wrong kind is removed first (7z cannot turn a file
  into a folder). Names the user skipped are simply not passed to 7z, and the ones
  they kept run under `-aoa` — the write is already agreed, so there is nothing left
  to prompt.
- **Progress is 7z's entry lines plus a stat of the file it is writing.** `extractArchive`
  reads `-bsp1 -bb1` stdout for the entry being written (its line field is a percentage
  for a solid block and a size, `0M`, once a tar is being piped) and polls the
  destination file's size every 120ms, so one huge entry still moves the `File` bar;
  the dialog's own two bars are the copy's. A stop kills the 7z child (an archive can
  take minutes, so there is no wall-clock timeout — the stop is the escape) and
  `fs:extract` takes back the top-level entries that were not there before, plus the
  folder it made, exactly as a stopped copy takes its half-written entry back. A
  failure exit (7z's 2 and up) leaves what it wrote and reports 7z's own words; a
  selection the listing could not find is reported as failed (`ENOENT`) rather than
  handed to 7z, which answers "No files to process" with a success code.
- **A `tar.gz`-style wrapper is extracted through the same pipe the reader uses** —
  `x -so` of the wrapper into `x -si -ttar -o<dest>` — so the tar is never written to
  disk on its own. The mode is `extract` in the transfer store (its own verb,
  `Extracting`), and the dialog counts it as a transfer, so a background pill and
  `Esc` work as they do for a copy.
- **Compressing is a new archive, never an update.** The row menu offers
  `Compress…` (`C`) on a real folder's marks or cursor row, and the dialog asks only
  for a name and a format — **Zip** (the default), **7z**, **Tar.gz**, **Tar.bz2**,
  **Tar.xz**, **Tar** — because the place is the pane's own folder: it is a "make
  this here" row operation, not a transfer between panes. The formats are **chips**,
  all visible at once, and the two fields follow each other both ways: a chip
  rewrites the extension (`withArchiveExtension`), and an extension typed into the
  name selects its format (`formatForName`, short spellings included), so the name
  and the choice can never disagree about what is written. The name proposed is the
  single entry's own (`report.pdf` → `report.zip`, compound extensions dropped
  whole) or, for a set, the folder's (`download.zip`); the resolved path is shown
  under the field. `fs:compress` writes to `.mc-compress-<id>.<ext>` in the
  destination and renames it into place only once it is whole, so a stop or a
  failure leaves an archive that was already there untouched; a taken name is the
  same collision question a copy's is, asked before the first byte. `tar.gz` is two
  passes — a tar in a staging folder, then a gzip of it — with a tar-size estimate
  (`inputBytes + files × 1536 + 20480`) as the job's weight so the bar never jumps
  backwards. Progress is the percent 7z rewrites into its stdout line (its update is
  a backspace-overwritten line, not one line per report) plus a `+ entry` line per
  file; the mode is `compress` in the transfer store. Local only, like everything
  else that asks this machine's 7z.

### The preview footer

- **A pane footer previews the image under its cursor.** `fs:read-image` returns a
  `data:` URL (shared map in `src/shared/image.ts`); space is reserved from the
  moment the cursor lands. The strip's *growth* is animated, its shrink snaps;
  `listSlack` keeps the rows from moving; `fs:image-size` reads the header (EXIF
  aware) so the box is the right ratio before the image arrives. Reads settle
  (`PREVIEW_SETTLE_MS`), are keyed by path+size/mtime, token-guarded and cached in
  main. ≤16 MiB travels as bytes, larger is downscaled to 512px; ≥64 MiB and
  undecodable is refused.
- **A pane footer plays the video under its cursor, silently.** `mc-media` is a
  ranged stream (`src/main/media.ts`); the element is muted and plays once. The
  bar shows position/length (`fs:video-duration` for an encoded clip). A `.mov` is
  served as `video/mp4` (`videoMimeFor`). The element mounts only after the cursor
  settles. The hardware video decoder is disabled in `src/main/index.ts`.
- **Audio plays in the status bar, not in a display.** It has no picture, so the
  footer stays at the strip's plain height and the player — play/pause, position,
  a seek track and the length — sits beside the row. `src/shared/audio.ts` lists
  only the containers Chromium's audio stack decodes; `mc-media` serves them
  ranged and main does no transcoding. Enter, Space and a double-click start/stop
  it; the arrows seek it. Its position is read from the element's clock every
  frame and carried between readings by the wall clock — a media clock reports in
  the audio device's own period, so a bar drawn straight from it would step — and
  the bar slides rather than stepping with `timeupdate`. The playing row carries
  the same answer in its own right: a 2px hairline along its bottom edge, filled
  to the played fraction in white on a faint track, so the row the eye is on
  shows the progress without a glance down at the strip. It is a child of the
  row, scaled with `scaleX` rather than resized so a frame of playback never
  re-lays the row out, and it is drawn only once playback has begun
  (`audioStarted`) so a row the cursor merely passes over stays plain. The wall
  carries the same hairline on the playing tile's picture box, so the answer
  belongs to the entry and not to the drawing — the row list and the wall are two
  drawings of one listing. While the clip plays, the file icon becomes a play
  triangle — the same one the footer's button draws — in the row and in the tile
  alike, so the entry reads as the
  player's without a glance down at the strip. A clip that plays to its end is put
  back as `Escape` puts it back: the bar and the triangle go and the readout returns
  to zero, so the plain bar is what remains. `Escape` stops the sound and puts the
  row back as it was before playback began — a "stop", not a "pause", so the plain
  bar returns. `stageTarget` refuses audio, so no display ever opens for it.
- **A pane footer shows a PDF's page, and a display stacks the whole document.**
  A PDF is not one picture, so main renders a *page*: `pdftocairo`
  (`MC_PDFTOCAIRO`) at the width the box needs, as a PNG `data:` URL, alongside
  `pdfinfo` (`MC_PDFINFO`) for the page count and every page's shape. Both are
  gated on poppler being there (`fs:can-render-pdf`, asked once as transcode
  support is); without it a `.pdf` is not media and `Enter` opens it with the
  system. `fs:pdf-page` and `fs:pdf-info` are cached in main by path+size/mtime,
  page and width. The footer asks for 320px wide; the display lays its pages out
  from the header — stacked vertically, at the pane's width — and renders the page
  or two near the viewport at `devicePixelRatio` (capped at 2400), windowed like
  the listing. The wheel **scrolls** it; the transport and the arrows jump between
  pages by scrolling to them. The page in view is shared state (`lib/pdf.ts`), not
  handed across like a clip: a page costs nothing to show twice, and a display and
  a footer have to agree on which one is on screen.
- **A typeset document keeps no footer box.** A markdown or mermaid file is read
  for the display, not for the strip: a page of prose at 160×64 says nothing, so
  `footerTall` and `previewVisible` stand down for the `doc` kind and the cursor
  move reads nothing. In the wall a display still grows out of the cursor's tile
  (`previewRect`), since the tile is what the user is looking at.

### Display and full-screen

- **A display is a mode of the panes, not a third overlay.** `Enter` hands media
  to the *other* pane; the cursor stays and the asking pane keeps the keyboard.
  `Ctrl+Alt+Enter` does the same and eases the asking pane down to a third
  (`PREVIEW_SPLIT`), giving the preview the larger share; leaving the preview
  eases the split back, unless the user dragged the divider meanwhile.
  `Ctrl+Alt+0` centers an off-centre split (the divider button's keyboard
  door, with the key and tooltip spelled in `shared/panes.ts`), clearing the
  preview's remembered split so leaving the preview keeps the centre.
  The listing is blurred behind it (`filter` + `clip-path: inset(0)`). What shows
  is derived from the cursor (`stageTarget`). `Tab` is claimed; `Ctrl+U` carries
  the display. The reveal grows out of / shrinks back onto the footer thumbnail;
  the clip's sound is ramped (muted at rest) and it does not loop. The display
  *takes the clip over* (`stage-clock` + `resumeAt` both ways). `seekPreview` on
  the arrows, `wheelScrub` on the wheel (`overStageMedia` distinguishes the
  picture/transport from the folder). A PDF is a document rather than a picture:
  its display is a scroll box of stacked pages, so the wheel is left to the
  browser to scroll it, while `seekStage` and the transport turn a page by
  scrolling to it, and the page under the top of the box is the shared page the
  footer reads. **`Ctrl+wheel`, or the right button held while the wheel turns,
  magnifies the page under the pointer instead** (`zoomPdfAt`): it steps the same
  ladder as `Alt+=`/`Alt+-` and puts the scroll back so the ink under the pointer
  stays there. A **middle-button drag pans** the document (`onPdfPanStart`): the
  box's own scroll follows the pointer, both ways, since a magnified page is wider
  than the box as often as it is taller — and the press's default is called off, or
  the middle button's paste (and, where a browser offers it, its autoscroll) would
  be reading the same gesture.
  The scroll box *is* the display's media element (`stageMedia`), so
  it carries `origin-top-left` like the clip and the still do — `handoffTransform`
  scales about the element's top-left, and at the default centre origin the reveal
  would start half a pane to the right of the thumbnail it grows out of. That scale
  is by width, and the media's own rectangle is *centred* on the target it flies to
  (its fourth argument, which only the transport bar leaves off — the bar grows out
  from *under* the thumbnail, so its top edge is what has to sit on the target):
  the two rectangles rarely share an aspect — a letterboxed picture, a wall tile,
  and above all a 3D model, whose drawn rectangle is a centred square of the box's
  *height* (three.js fits the model to the vertical field of view; the box's width
  says nothing about how large it looks) — and a
  corner-pinned flight of those starts short of the middle and lands beside the
  thumbnail it belongs to. Its
  transport carries the fit switch — fill the box's width, or scale a whole page
  into it (`pdfView.mode`, `Alt+W`/`Alt+P`) — and a magnification (`pdfView.scale`,
  `Alt+=`/`Alt+-`, a fixed ladder of steps in `shared/pdf.ts`), with the two fit
  buttons and the `-`/percentage/`+` group at its right end. Rotation
  (`pdfView.rotation`, `Alt+R`/`Alt+Shift+R`, and its button there) turns each
  page's whole content box — raster, text layer and highlight — in the renderer;
  a sideways page swaps its slot's aspect and asks for the raster at its
  **unrotated** width (the box's height), and the paragraph-drag pointer mapping
  is inverted through the turn. The two are one state,
  either a fit or a magnification of the box's own width: a fit keeps filling the
  box as the box changes, while a magnification chosen by hand is the same fraction
  of the width however the pane is resized. The percentage's reference is the
  *box's width*, not the page's size in inches — the thing on screen a reader can
  point at, and the reason **fit width is exactly 100%** (`Fit width — 100%` is what
  its tooltip says) while fit-page reads as the fraction of the width a page takes
  when its *height* is what was fitted. `+`/`-` step from the percentage *shown* —
  a page fitted at 80% steps to 100%, not to 80% of a rung — and so leave the fit
  behind. Above 100% the page is wider than the box and scrolls sideways
  (`overflow-x` is `auto`). The state is remembered in `userData/pdf-view.json`.
  Each page also carries an **invisible text layer** (`pdftotext -bbox-layout`
  through `fs:pdf-text`): every word is a
  transparent `span` at the box the tool reported for it, scaled to the width the
  page is drawn at, laid over the raster — so a drag selects the page's text and
  `Ctrl+C` copies it (the copy is made by the app from the selection's text —
  remembered as it is made, so a focus change or a reloaded display folding the
  selection away cannot hand the copy back to the row's name — rather than left to
  the browser). The separating space is written as an *expression*
  (`word.text + ' '`), never as template text: the template compiler's whitespace
  condensing drops a trailing space written between the interpolation and the close
  tag, and every word of the copy then runs into the next.
- **A PDF's selection highlight is drawn by the pane, not by the browser.**
  `pdfHighlightRects` in `FilePanel.vue`, with the native one turned off
  (`[data-pdf-text] ::selection` is transparent, `styles/pdf.css`): the browser's own
  highlight follows the *substitute font's* line box — a band a little taller than
  the words, a little low, and as wide as that font drew them rather than as wide as
  the word — while what is on screen is the raster it should be pointing at. So a
  translucent band is drawn per *run* of selected words on a line, from the word
  boxes the text was read from, at the line's own band and not a word's ink (which is
  shorter for a word with no descender in it, and a band that changed height word by
  word would read as a fault). Which words are selected is read from the selection's
  endpoints and their offsets, so the drawn highlight and what `Ctrl+C` copies cannot
  disagree; the selection itself is untouched.
- **The browser's paragraph is one word here, so a triple-click's is poppler's.**
  A word span is a block of its own (it has to be, to sit at its box), so poppler's
  text blocks are kept as each word's `block` and a **triple-click selects that
  block** as one range. Holding the button and dragging adds whole paragraphs from
  there (`paragraphDrag`), the word nearest the pointer deciding which end grows and
  across pages the layers' own order deciding the direction, so the paragraph the
  gesture began on is never lost. The nearest word is worked out from the word boxes
  rather than by hit-testing, because the
  boxes have gaps between them that the layer's own background fills. That is also
  why a PDF display has **no double-click-to-enlarge** (a double-click on a page is
  a word selection, as in any text; `Ctrl+Enter` and the row's triple-click still
  enlarge), why the panes' `Ctrl+C` keeps the *selection's* text rather than the
  row's name (`documentSelection` in `App.vue`; the row copy is what it stands aside
  for), and why the focus model stands down too: a press on the text layer must not
  have `restoreFocus` put the keyboard
  back on the command line, which folds the selection away as it focuses. The
  scroll box is `tabindex="-1"` so a press inside it keeps the keyboard there
  rather than dropping it to `<body>`, and `selectingText` (a window-wide
  pointerdown/up watch in `App.vue`) covers the drag before a selection exists. A
  key the panes did not claim is not lost to that: with the keyboard on the document
  it is handed back to the command line — `TerminalPane.forwardKey` re-dispatches it
  to xterm's textarea, so readline's keys, Backspace and Enter arrive as if typed
  there (a `forwardingToShell` guard keeps the synthetic event off `App.vue`'s own
  capture listener) — except a bare modifier or lock key (`MODIFIER_KEYS`), which
  xterm sends nothing for and which must not take the keyboard either: a `Ctrl`
  pressed on the way to `Ctrl+C` is the first half of the copy gesture, and
  focusing the command line with it would fold away the very selection the copy is
  about. (A copy with a selection up never reaches that path: it is
  claimed earlier and the selection's text put on the clipboard.)
  The page subtrees carry `v-memo`, so a scroll re-renders only the pages that
  enter or leave the window rather than every word of every page on screen.
- **A display request that names the same media is not a reload.** The panes
  re-derive the target from their cursor (`stageTarget` → `previewTargetFor`) on
  every re-list, and that builds a *fresh* object each time, so `props.stage`
  changes identity whenever a directory is refreshed. The `props.stage` watcher
  compares kind, `encode` and `previewKeyFor` and returns early for the same media
  (`sameMedia`) — otherwise every refresh would tear the display down and build it
  again, which for a PDF drops its text layer and the user's selection with it.
- **A clip action is answered by a YouTube-style OSD** (`PlaybackOsd.vue`,
  `styles/osd.css`) that owns only the animation and reports done via a `done`
  event; one per surface. `seek()` flashes, a transport drag does not.
- **The full-screen mode is the same display over the whole window** (`Ctrl+Enter`
  / triple-click). The overlay becomes `fixed inset-0 z-50`; the full-screen
  presentation owns `Tab` and `Escape` window-wide. A presentation change travels
  (`switchStagePresentation`, `stageTravelling` at `z-40`); the backdrop is
  `stageBackdrop` (faded, not switched); leaving latches `fullscreenPresentation`.
  The pane row must be `isolate` **and** `relative z-10`. **The click run is counted
  in the pane, and taken on the scroller rather than on a row.** `event.detail === 3`
  is deliberately unused: the second click starts the pane display, and the work that
  takes lands between it and the third, so a count the browser takes from how clicks
  are *handled* runs out and a quick triple-click stops at the double-click that
  displayed the file. `onListClick` is fed by both scrollers — the details `<ul>` and
  the wall's, which forwards `list-click` — and reads the entry from `[data-path]`; a
  click that landed on no row at all *continues* the run on the cursor's entry
  instead of starting one, because a press and its release can end up sharing no row
  (the display the same clicks build replaces the DOM under the pointer), and the
  browser then dispatches the click to their nearest common ancestor, where a handler
  on the row would never hear it. `countEntryClick` counts three within
  `TRIPLE_CLICK_MS`, from the events' own `timeStamp`s.

### Documents

- **`Enter` on a `.md` or `.mmd` typesets it in the display; nothing has to be
  installed.** The `doc` preview kind (`lib/preview.ts`) is decided by
  `shared/doc.ts`'s extension lists — markdown (`md`, `markdown`, `mdown`, `mkdn`,
  `mkd`, `mdwn`, `mdx`) and mermaid (`mmd`, `mermaid`). Unlike a PDF or a clip it
  needs no binary and no real file on disk, so it previews inside an archive as
  readily as beside it, and a remote target reads it over the relay. The display
  is the only place it shows: the footer keeps its compact size (see "The preview
  footer"), and its surface is an opaque `bg-bg` — a page of prose must not have
  the blurred listing behind an ordinary display showing through it.
- **F4 edits the document where it stands.** The pane becomes the editor and the
  other pane its live preview, following the buffer as it is typed; the session,
  its modal keys, the discard question and the workspace rule are in "The viewer".
  F3 still opens the raw text in the overlay.
- **The document is read whole and typeset in the renderer.** `loadStage` reads it
  through the target's `fs:read`, and `MarkdownViewer.vue` — a
  `defineAsyncComponent`, so marked, DOMPurify, mermaid and js-yaml sit in a lazy
  chunk — draws it. Markup is parsed by marked and then **sanitized by
  DOMPurify**: a document is untrusted input, so its raw HTML, event handlers and
  scripts are stripped before any of it reaches the display. `ready` is emitted
  only after the typesetting (and every diagram) is done, which is also the
  reveal. A file past the reader's limit is shown as far as it goes, with a note
  at its end saying so. A leading **front matter** block is split off before the
  prose is parsed — its opening `---` would otherwise be read as a setext
  heading — and shown as a card of key/value rows (`splitFrontMatter` in
  `shared/doc.ts`; YAML is parsed with js-yaml's failsafe schema so a date stays
  the string it was written as, a list is joined, a nested map is flattened, and
  TOML or an unparseable block is shown as its source).
- **Mermaid is drawn in place of its source.** A `mermaid` fence in markdown
  and a whole `.mmd` file both go through one `mermaid.render` per diagram, with
  `securityLevel: 'strict'` (its labels are sanitized and click handlers ignored)
  and the app's own theme colours — the node fill and border are `surface-2` and
  `border`, and `dropShadow: 'none'` with `useGradient: false` remove the dark
  theme's white-ish glow and light-to-dark gradient stroke, which read as a glare
  around every rectangle on a flat reading surface. Mermaid is configured for the
  palette in force (`dark`, or `default` on a light page) and a theme change
  typesets the document again — a drawing's colours are baked into its SVG. A
  diagram that will not parse is shown as its source with a note instead of taking
  the document down.
  `mermaid` is imported only when a diagram is actually drawn — a folder of prose
  never pays for it.
  A drawing gets its **own viewport**: a diagram inside prose is fitted to the
  column when it appears, while a standalone `.mmd` — the diagram *is* the
  document — opens at its own size. The bar in its corner (`−`, the percentage,
  `+`; the percentage refits) plus `Ctrl+wheel` zooms it about the pointer, while
  a drag pans it once it is bigger than the box. A zoomed drawing scrolls inside
  that viewport rather than growing the page; a fitted one follows a resized
  pane, and the standalone page is pinned to the display's height
  (`height: 100%` with `min-height: 0` down the flex chain) so the viewport has
  two bounded edges and a drag pans both ways. The SVG's own
  `width`/`height`/`max-width` are discarded in favour of its viewBox, so the
  zoom is a true proportion of the drawing.
- **A code fence is coloured by the same highlighter the viewer uses.** Marked
  leaves `pre > code.language-x` flat; `colourFences` in `MarkdownViewer.vue` asks
  `highlightCode` (`lib/shiki.ts`) for the fence's language and swaps in Shiki's
  inline-colour HTML — the block keeps the card the markdown styles give it. Run
  after the mermaid fences (whose `<pre>` is gone by then), awaited before `ready`,
  and skipped for a fence nothing knows, which stays plain rather than borrowing a
  neighbour's colours. The HTML is generated from escaped text, not document
  content, so it goes in as markup the way `drawFences` mounts a diagram.
- **A document's own references are resolved by `shared/doc.ts`.** A relative
  image is read through the pane's target (`fs:read-image`) and handed to the
  `<img>` as a `data:` URL — inside an archive too — so a screenshot beside the
  file shows; a missing sibling is left as its alt text. A picture the document
  addresses by URL is fetched by **main** instead (`fs:doc-image`,
  `src/main/docImage.ts`), because the renderer's CSP has no `img-src` for the
  web and a document must not be able to widen it: `http:`/`https:` only, timed,
  capped at 16 MiB and shrunk past 2 MiB, cached by URL, and never waited for —
  the display reveals with the alt text and the picture fills in when it lands. A
  `#fragment` scrolls to the heading (headings are given GitHub-style slugs), a
  page goes to the system's browser through `fs:open-external` (only
  `http`/`https`/`mailto` are accepted), and a relative link is followed **in the
  app**: `doc-link` reaches `App.vue`, which moves the asking pane's cursor to the
  linked file (or into it, when the link ends in `/`), so a link between two
  documents opens the next one in the same display. Every link carries its target
  in a tooltip: a hover shows the page as written, or the path a relative link
  resolves to, in the app's own chip (`lib/tooltip.ts`) rather than a native
  `title`, so it reads in the document's colours and keeps the author's own title
  as its leading line.
- **The display scrolls natively and its text is selectable.** `onStageWheel`
  leaves a document's wheel to the browser (as it does a PDF's), the box carries
  `data-doc-scroll` so a press keeps the keyboard there, and the typeset text is
  `data-doc-text`, which is what `selectingText` and `documentSelection` in
  `App.vue` look for: `Ctrl+C` copies the selection rather than the row's name,
  and the focus model stands down rather than folding it away.

### Spreadsheets

- **CSV and TSV are a native preview kind (`sheet`), rendered as a spreadsheet in
  the preview pane.** `isSheetName`/`sheetFormatFor` in `shared/sheet.ts` decide
  the kind in `previewKindFor` before the archive refusal, so a sheet previews
  inside an archive and over a remote target too; the footer keeps its compact
  size (no thumbnail box), and `Enter` opens the grid in the other pane.
- **The preview pane is also the editor.** Clicking a cell focuses the grid; `F4`
  does the same directly. Arrow keys move the active cell, typing or
  `Enter`/`F2` edits it, double-click edits in place, `Shift`+arrows or dragging
  selects a range, `Delete`/`Backspace` clears the selection, `Ctrl+C`/`Ctrl+V`
  copy and paste TSV, `Ctrl+Z`/`Ctrl+Shift+Z` undo and redo, and `Ctrl+S` saves.
  The toolbar offers Undo, Redo, add/delete row and column, and Save. Row
  windowing keeps large files responsive; column widths are measured from each
  column's widest value (clamped 56–420px) so narrow fields stay compact and long
  notes get room. Clicking a column or row header selects that whole column or row.
  `Tab` keeps the app's pane-switch gesture rather than
  moving between cells: from the file list it switches to the spreadsheet pane
  and focuses its grid, while from the grid or a cell editor it commits the edit
  (through the blur), switches back to the file-list pane and returns the
  keyboard there.
- **The parser is lossless for everything untouched.** `parseSheet` records each
  field's raw token and quoting style and each row's own line ending (plus a BOM
  and a sniffed `,`/`;`/`\t` delimiter for CSV; `.tsv` forces tab). Saving encodes
  only edited cells, preserving original quoting when the cell was quoted, and
  only quotes a new value when it needs it. `commitSheet` re-bases the raw tokens
  after a successful save. `appendSheetRow`/`appendSheetColumn` and
  `deleteSheetRows`/`deleteSheetColumns` keep rows well formed and the eol style.
- **Saving goes through the asking pane's API (`fs:write`), local or remote.**
  The component reports dirty state with the displayed target and its API;
  `App.vue` pins `sheetHold` on that target while dirty, so moving the asking
  pane's cursor or starting another edit cannot unmount the grid and lose work.
  Leaving a dirty sheet (`Esc`, right-click, `Enter` toggling the display, a
  workspace change) stages the same `ConfirmDiscard`; leaving a clean display
  also switches the active pane back to the file list and returns the keyboard
  there. A successful save clears the hold, refreshes the asking pane and keeps
  the same grid mounted (same path is enough for a sheet — an mtime change from
  our own save must not reload it). A sheet inside an archive or past the 8 MiB
  read ceiling is read-only.
- **A focused sheet owns its keys.** The app claims only `Escape` (cancel the cell
  editor, or leave/discard), `Tab` (switch pane), `Ctrl+S` (save) and `F1`; the
  grid's handler owns the rest, and `App.vue` returns before pane shortcuts, the
  shell hand-back, or the copy-the-row-name `Ctrl+C`. The grid stops left-press
  propagation so the pane's focus model cannot steal the keyboard, while
  right-press still bubbles for the quick right-click that leaves the display.
  `onStageWheel` leaves a sheet's wheel to native scrolling.

### Models

- **One preview kind, two families, split by extension** (`shared/model.ts`). A
  *mesh* format (stl, 3mf, obj, ply, gltf/glb) is the file's own triangles: main
  reads the bytes (`fs:read-model`) and the renderer parses them through three.js
  (`lib/model.ts`) — no system dependency at all. A *CAD* document (step, stp,
  iges, igs, `.fcstd`) is a boundary representation no mesh loader can open, so
  main meshes it to STL through FreeCAD (`main/model.ts`, `MC_FREECAD`) first —
  and, like a PDF without poppler, it is **not a model at all** where FreeCAD is
  missing (`fs:can-render-model` is the probe, asked once like the others, so
  `Enter` opens such a file with the system instead). A converted file comes back
  as `{format: 'stl'}`, whatever it was named, exactly as a PDF page arrives as a
  PNG. `fcstd` is the icon table's too (`fileIcon.ts`, the teal `threeD` cube).
  the binary is `freecadcmd` on `PATH` (the default); `MC_FREECAD` names another.
  A FreeCAD *AppImage* keeps `freecadcmd` *inside* itself rather than on `PATH`,
  so that machine needs a one-line wrapper — `exec /path/FreeCAD.AppImage freecadcmd
  "$@"` — saved as `freecadcmd` somewhere on `PATH`.
- **`openDocument` reads only `.fcstd`; a STEP/IGES goes in through
  `Import.insert`.** The conversion script `main/model.ts` generates branches on
  the extension. It exports the shapes that are **nobody's input**
  (`not o.InList`): a PartDesign Body is one solid, not the Body plus the Pad plus
  the Pocket stacked on top of one another. A document with no such top shape
  falls back to every shape. The conversion runs in a scratch dir, is killed on
  quit (`killAllModelConversions`) and is cached by path+size/mtime.
- **`ModelViewer.vue` owns a WebGL context and gives it back on unmount**
  (`dispose()` **and** `forceContextLoss()`): stepping the cursor across a folder
  of models must not push the browser past its context limit. It announces
  `ready` only once it has a non-zero box — a footer box that is still `v-show`n
  away measures zero — and the display's reveal grows out of that event.
- **Both canvases turn on their own; the display's is then handled.** The
  thumbnail auto-rotates at a throttled ~40fps (a still frame reads as a silhouette,
  and a 64px ambient box is not worth a monitor-rate redraw), and the enlarged one
  auto-rotates too — via `OrbitControls.autoRotate`, switched off on the controls'
  own `start` event — so it reads as a solid until the pointer takes it over, at
  which point the drag turns it and the wheel zooms it. **The display is not
  throttled**: it is drawn every frame the compositor offers (the monitor's own
  rate), and only when the camera actually moved — hung on the controls' own
  `change`, not on what the tick's `update()` returns, because the wheel applies its
  dolly *inside* the controls' event and a render keyed to the tick would miss it (the
  camera dollies, the picture waits for the next drag to draw it) — so an
  idle, settled, non-spinning display costs nothing. The display's controls pan on
  the **middle button**, as a PDF document does — the same drag pans either — with
  the focus held within the model's own size so a drag can move it about but not
  lose it off the edge of the box. The right button is deliberately **left unbound**
  by the controls: on the display it is its own gesture (a quick right-click leaves
  the mode), so the left button goes on turning the model, and the middle press's
  default is called off (`onCanvasMiddleButton`, on the press, the release and the
  click the release turns into — the X11 primary-selection paste it offers would land
  on the command line) because a browser would otherwise
  start its own autoscroll on that button. `onStageWheel` hands a model's wheel to the
  controls rather than stepping the folder (as it does for a PDF's scroll), and
  `stageMedia` is the wrapper `div` the reveal measures and moves, the canvas inside
  it being what draws.
- **`three` is pure JS, bundled by Vite**, so it needs no `wasm-unsafe-eval` — only
  `blob:` in the CSP's `connect-src` and `img-src`, because `GLTFLoader` turns a
  GLB's embedded textures into object URLs and `ImageBitmapLoader` fetches them.
  Without it the texture loads fail, and a material with a white `emissiveFactor`
  (boom-box, lantern, toy-car, water-bottle) renders as an unshaded white solid.
  It is one of the app's large renderer dependencies (mermaid is the other), so
  `ModelViewer` is a `defineAsyncComponent` (`FilePanel.vue`): three and its
  loaders sit in their own lazy chunk, fetched when a row really is a model,
  exactly as Monaco is kept out of the main chunk.

### Media codecs

- **A clip Chromium cannot play is transcoded, when ffmpeg is there.** A second
  extension list in `src/shared/video.ts`; H.264 at ≤720px with sound, streamed as
  it is produced (`empty_moov` + `frag_keyframe`, keyframe every 30 frames). `from`
  is the whole of seeking (`-ss` before input); length comes from
  `fs:video-duration`. Gated on `fs:can-transcode`; `MC_FFMPEG` names the binary.
- **A container Chromium demuxes is not a stream Chromium decodes.** `videoCodec.ts`
  box-walks to the `stsd` sample entry; `DECODABLE_VIDEO_CODECS` (avc1/avc3,
  vp08/vp09, av01) vs `codecNeedsTranscode`. The answer rides
  `PreviewTarget.encode`; `probeVideoCodec` asks `fs:video-codec` on the cursor
  move, memoized by path/size/mtime. The verdict settles only once the header is
  read, so a footer preview can collapse a moment after the extension claimed it.

### The viewer

- **Editing a document is not the overlay; it is the pane and its neighbour.**
  F4 on a markdown or mermaid file (`docFormatFor` says so) does not open
  `FileViewer` over everything: the file is read exactly as the overlay's would be
  (baseline included), and the app opens a `DocEditSession` whose *owning pane*
  renders the editor in place (`FilePanel`'s `editor` prop, an embedded
  `FileViewer` at `absolute inset-0`) while the other pane shows the rendered
  document. The session takes the display the app already has — `stageSide` is
  the other pane, `stageTarget` is the session's document rather than the
  cursor's, and `StageRequest.text` carries the buffer. A changed `text` on the
  same target is the same display re-typesetting in place (`sameMedia` in
  `FilePanel`), never a reload. The pane's editor carries **no minimap**: it is
  half a window wide, so the strip costs more than the overview it gives, while
  the full-window overlay viewer still has room for it.
- **The editor hands its buffer over on a throttle** (`PREVIEW_INTERVAL_MS`,
  180ms) and once more on unmount, so the preview follows typing a few times a
  second without typesetting every keystroke, and a session that ends between two
  sends is not lost. The viewer re-typesets on its own shorter debounce, restores
  the display's scroll position, caches resolved images and mermaid markup, and
  keeps each diagram's zoom — a live re-render must not throw the reader back to
  the top or reset a diagram they zoomed.
- **The session is modal like the overlay.** `Escape` closes it through
  `isDirty()` → `ConfirmDiscard`; `Ctrl+S` saves wherever the keyboard is (the
  preview as readily as the buffer), and every other key is Monaco's — except
  `Ctrl+U`, which exchanges the two panes' columns as it does everywhere else, so
  the editor moves to the other side. It is the same card shuffle: a ghost is the
  whole pane, so the editor overlay and the rendered preview travel with it (the
  clone is inert and goes in 260ms). The
  display's own leave gestures (a right-click on the preview, `stage-off`) route
  through the same close. A workspace change is refused while the buffer is
  dirty — the editor lives inside the pane, so switching tabs would unmount it —
  and takes the session's clean buffer with it when it is allowed.
- **The viewer is a modal overlay over the panes and terminal.** While open, the
  window handler consumes only `Escape` (the rest is Monaco's). Closing is
  delegated to `isDirty()` via a template ref, then `ConfirmDiscard`; a save
  failure sets `saveError`, never `error` (which would unmount the buffer). A
  `truncated` file is refused for editing.
- **A file nothing can be shown of never opens the viewer.** `openViewer` reads
  first and hands the `FileContent` in; a refusal is the *pane's* notice, worded
  for the user (`EBINARY` special-cased). The read is token-guarded.
- **Viewing (F3) has no cursor** — the remap uses `editor.addAction(...)`, never
  `addCommand`, at the core `scroll*` ids, gated on `'textInputFocus'`. `addCommand`
  leaks a global keybinding that outlives the view and swallows a later F4 editor's
  arrows. The caret is hidden by `styles/viewer.css`.
- **The editor wraps its lines by default, and `Alt+Z` turns that off.** A long
  line that runs off the edge is the common nuisance — prose is written to a
  width — while code is where an unwrapped line reads better, so the gesture is a
  choice rather than a rule. The preference is one for the whole app
  (`useEditorWrap`), shared by the overlay and a pane's in-place editor, and its
  key and two tooltips are spelled once in `shared/editorWrap.ts`. The header's
  **Wrap** button is the same gesture by pointer, and the state is a session
  preference: the next launch opens wrapped again.
- **Monaco is imported lazily**, workers answered by `MonacoEnvironment.getWorker`
  via Vite `?worker` imports; `fs:read` uses `O_RDONLY | O_NONBLOCK` + a NUL test +
  an 8 MiB ceiling. The language is the **name first, the shebang second**
  (`languageFor`); only interpreters with a fitting tokenizer are mapped, a curated
  name matches as a whole name, a dotted tail (`bash.bashrc`) or a bare head
  (`Dockerfile.dev`), and `/usr/bin/env` is followed past its options and
  `VAR=value` assignments.
- **Shiki is the highlighter** (`lib/shiki.ts`): the TextMate grammars VS Code uses,
  ~200 languages, installed over Monaco with `setTokensProvider` — the same door
  Monarch uses — so a language with a Shiki grammar is coloured by Shiki and one
  without keeps Monaco's tokenizer. The JavaScript regex engine is deliberate
  (Oniguruma is WebAssembly, and the CSP has no `wasm-unsafe-eval`), `dark-plus`
  and `light-plus` are both loaded and each **inherits** `vs-dark`/`vs` so the
  leftover Monarch languages stay coloured, and the grammars are one lazy chunk
  each (`lib/shikiLanguages.ts`, a generated table). A palette switch
  re-registers each loaded language's provider from the other theme's colour map
  and calls `editor.setTheme` — the grammar is not reloaded. Fence highlighting in
  the document viewer is the same highlighter (`highlightCode`).
- **The changed-line view is diffed in the renderer and hidden until asked
  for**, against a HEAD baseline main reads (`git:file-base`, `git show
  HEAD:<rel>`): `Alt+D`/the header's **Diff** button toggles it, and
  `Alt+S`/**Side by side** puts HEAD in a second read-only editor beside the
  working copy instead of interleaving it. `lib/diff.ts` is a plain LCS over the
  two files' lines with the common head/tail trimmed first, so the marks update
  live as the buffer is edited (debounced) rather than being a snapshot that
  drifts under the caret. The buffer's side is a tinted line and a gutter bar
  (green added, amber modified); HEAD's removed side has no buffer line to tint
  in the inline view, so the viewer draws it as a **view zone** above the run, in
  the editor's own font and line height (`removedLinesNode`), with a triangle
  left in the gutter and a red ruler mark. Side by side tints the removed lines
  in the baseline editor, and `sideBySideSpacers` inserts blank zones on the
  shorter side of each change so the two editors stay level and sync scroll;
  wrapping is off in that layout. A run that pairs equal baseline and buffer
  lines is matched line by line and each pair's common ends trimmed (`lineSpan`),
  and the stretch that actually differs is highlighted more strongly. Lines are
  compared without their terminators, so a CRLF checkout does not differ from the
  LF blob. Both diff preferences are session-wide and off by default; App.vue
  still prefetches a changed file's baseline, and any file fetches its own the
  first time the diff is turned on (or the buffer is edited while it is shown).
  `lib/diffFind.ts` gives one find widget both sides of the diff: inline it
  searches the removed view zones too, mapping their matches onto the anchor
  line beside each zone; side by side it searches the baseline model as well,
  orders matches by the aligned visual rows, highlights them in the baseline
  editor and routes the baseline's own find keys to the primary widget. An
  ignored path gets no baseline (a
  `truncated` read or a symlink gets none either, because the part that could not
  be shown — or the link's own text — would read as a whole file of deletions);
  a path HEAD has no blob for reads as wholly added. The palette is the panes'
  (`DIFF_COLORS` from `gitMark.ts`); `styles/diff.css` paints the lines, the
  gutter bars, the removal tint and the stronger inline highlight, and the
  overview ruler takes the same hues.

### The terminal

- **The mono font is bundled** (`JetBrainsMono Nerd Font Mono`, `@font-face` over
  the two TTFs in `src/renderer/src/assets/fonts/`); `TerminalPane` re-fits on
  `document.fonts.ready`, since the first `fit()` measures a fallback.
- **The terminal's cell is the font's own line box** (`lineHeight: 1.0` → 16px),
  which is what keeps a TUI's frames joined. `customGlyphs` does nothing under the
  DOM renderer.
- **The terminal is a surface of its own**: xterm `background`/`cursorAccent` are
  the `--terminal-*` tokens (the dark palette's `surface-2`, the light palette's
  white page), and the sixteen ANSI slots are **xterm's defaults** in the dark
  palette and VS Code's light terminal set in the light one. The theme is handed
  over again through `term.options.theme` when the palette changes — a live shell
  is not reloaded to be recoloured.
- **A replay is parsed with the input side held.** `attachTerminal` hands a fresh
  view the session's history, and a terminal *answers* what it parses — device
  attributes, a cursor position, a colour — on the same `onData` a keystroke
  arrives on. Replayed, those answers are the reply to a question nobody is
  asking any more, and the pty reads them as typing: every workspace switch typed
  `1;2c0;276;0c` onto the command line. `TerminalPane.replaying` is dropped on
  the replay write's own callback, so live output is still answered.
- **The strip says only whether the command line is busy.** Busy is
  `!shell.idle` (a child owns the foreground process group) or xterm's active
  buffer being the alternate one (a full-screen program). A multiplexer's client
  answers neither question for itself — it holds the alternate screen for ever
  and shares the login shell's process group — so `PtyStateSnapshot.mux` makes
  the state be read from **the pane**: the directory from
  `pane_current_path`, and the prompt from the pane's own shell (`pane_pid`),
  whose `tpgid` is the same test a plain shell gets. `mux` then only silences the
  client's screen half. `TerminalPane` derives the boolean itself and draws an
  orange rule
  (`--color-warning`) one pixel below the panes' outline, just above the command
  line. The rule is 2px and absolutely positioned, so it never takes a row or
  changes the pty's geometry; it fades in and out with the state
  (`styles/terminal-busy.css`). It is hidden when the terminal is expanded,
  because the panes are then hidden too and the bar exists to warn from outside
  the terminal.

### Keyboard and focus

- **Intercepted keys must `stopPropagation`, not just `preventDefault`.** xterm
  ignores `defaultPrevented`; `consume()` in `App.vue` does both, registered in
  setup so it runs ahead of xterm's.
- **Incremental search holds DOM focus in its input**, so `handlePaneKey` lets
  editing keys through and intercepts only navigation keys.
- **A search keystroke that would leave nothing to find is refused.** `updateSearch`
  returns whether it took; on a refusal the pane restores the last good query and
  pulses the field red (`styles/search.css`), so the listing never blanks out.
- **Focus model:** the command line holds focus whenever the terminal does not, so
  `focusPanes()` focuses the command line. The search box and the terminal are the
  other two targets. A press anywhere in the pane's own title bar `preventDefault`s
  too: that bar is pointer chrome, and without it the button a press landed on takes
  the focus back a moment after `focusPanes()` gave it away — then wears the focus
  ring the first time an arrow key makes it `:focus-visible`.
- **The function key bar is the keyboard's row, not a second table of gestures.**
  `KeyBar.vue` draws `shared/keyBar.ts`'s slots and a press dispatches that key
  (`lib/keyBar.ts` builds the `keydown`, `code` and all), so a slot does whatever
  the key would wherever the pane is now and the row cannot drift from the key
  model. It is pointer chrome like a pane title and takes no focus
  (`mousedown.prevent`). Its chevron is pinned outside the collapsing height
  (`overflow: hidden` on the row alone), so the door back stays put and never
  leaves the screen; the shown state is the window's and is remembered
  (`useKeyBar`, `userData/key-bar.json`). The row is drawn only while the terminal
  is collapsed, and it carries no z-rank, so a full-screen display (the pane row's
  `z-10`) covers it — while the terminal is `isolate`, or its archive scrim's
  `z-10` would paint over the chevron hanging above its right end. The slots stop
  at `F8`: `F9` is the family's menu bar and `F10` its quit, and this app has
  neither.

### Styling

- **Tailwind v4 is configured CSS-first** (`@theme` in `styles/main.css`), no
  `tailwind.config.js`. Theme tokens are the design system — prefer `bg-surface`,
  `text-fg-dim`, `border-border` over raw hex.
- **The light palette is the dark one's counterpart, switched by
  `html[data-theme='light']`**, and `color-scheme` follows it so the platform's own
  parts (a select's list, a caret) match. The row a cursor is on takes
  `bg-cursor-band`, a token of its own: in light mode it is a pale blue the rows'
  text sits on, while `accent` stays the button's blue (where `text-white` is
  right). Do not paint a selection with `bg-accent` — black text on a button's blue
  is the bug that split them.
- **A palette reaches the things the app does not draw itself, in both
  directions.** The terminal takes `--terminal-*` and its own ANSI set and is
  re-themed through xterm's options when the palette changes; Shiki loads Dark+
  and Light+ together and a switch re-registers the same grammars from the other
  colour map (a `codeToHtml` of a fence moves Shiki's own current theme, which is
  why a provider is always built right after `setTheme`); the document viewer
  typesets again, since a mermaid drawing's and a fence's colours are baked in.
- **`System` follows the desktop, and the main process answers the same question
  for the window's backing colour** (`main/appearance.ts`, `nativeTheme`): the
  backing shows before the first paint and in a resize's gap, so a light window
  must not be backed dark. The renderer reads the state before it mounts
  (`main.ts` / `picker/main.ts`), so the first frame is the remembered palette.
- **Animations off is one CSS rule plus the JavaScript's own question.**
  `html[data-animations='off']` zeroes every transition and animation onto its end
  state; `lib/motion.ts` runs a Web Animations flight for no time (its `finished`
  must still settle), and `withViewTransition`, `playHideAnimation`,
  `playSwapAnimation` and the progress fill's creep ask `animationsEnabled` before
  they build anything to animate.
- **The settings live on the F1 help screen**, as a fixed panel in the window's
  corner that the callout layout reserves room for (as it does the exit badge) and
  that a `ResizeObserver` re-lays out when its words wrap. The title bar's gear
  drops the same `AppearanceSettings` panel as a popover of its own — the gear
  answers with settings, never with the callouts (`toggleSettings`), and the two
  surfaces close each other. Either one keeps Tab inside the panel and lets
  Enter/Space press the focused control. Do not add a second settings window
  beside them.
- **The search field rides `text-rendering: optimizeSpeed`** (`styles/search.css`),
  against the body's `optimizeLegibility`. The mono font's underscore is an 80%
  dash on a 7.2px cell, so a sub-pixel glyph origin makes adjacent `_` fuse into one
  line or a dash fall between pixels and read as a space; snapping the advance to
  whole pixels keeps the count readable.
- **The search bar appears at once rather than growing into place**
  (`styles/search.css`). It answers a keystroke and the filter it applies is
  already re-listing the rows, so a clip-window ride that pushed the listing along
  under it only competed with what the user was typing; the bar is mounted with
  the mode and the listing moves in that one frame. Its refusal pulse is the
  field's only motion.
- **The renderer has a CSP** in `src/renderer/index.html`. `img-src data:` and
  `media-src mc-media:` are what let a footer show a preview the renderer has no
  URL for.
- **A hover text is still written as `title`, and the app draws it.** `lib/tooltip.ts`
  (installed from `main.ts`) lifts the attribute off the element on hover — which is
  what stops the platform's own pale rectangle — draws its text in one chip
  (`styles/tooltip.css`) and puts the attribute back when the pointer leaves, so
  nothing loses the description a screen reader reads. Do not hand-roll a hover
  bubble: a text that is built in the DOM (a document's link) rides `data-tip`, or
  `data-tip-mono` for a path. Every hover text — `title` or `data-tip` alike — waits
  the same settle (three quarters of a second) before it appears, and moving to
  another anchor starts that wait over, so passing over a listing or a toolbar
  shows nothing and only a stop is answered. The chip typesets what it is
  given — the first line of a multi-line text as a label over a hairline, a line
  opening with a `•` as a list item whose mark hangs outside wrapped text, a blank
  line as a second block, `(Ctrl+S)` / `Alt+Z` / `(Esc)` as key caps, and a lone
  path or timestamp in the mono face — so a call site only has to get the wording
  right. A `<select>`'s open list is not its control: the picker is drawn in the
  top layer, so a chip for the control would come up behind it with its edges round
  the menu. A pointer on the list still lifts the control's `title` — the platform's
  own tip over a menu is worse — but starts no chip (`overOpenPicker`). Reasoning
  in [`docs/design.md`](docs/design.md), "A hover text is the app's own chip".

## Conventions

- Keep filesystem and pty access in the main process; the renderer only talks to
  `window.mc`. Never enable `nodeIntegration`.
- IPC handlers return `Result<T>` instead of throwing across the bridge.
- **Never hand a reactive proxy across the bridge.** A `ref`/`reactive` wraps the
  arrays and objects inside it, and `ipcRenderer.invoke` refuses a proxy with
  "An object could not be cloned" before main ever sees the call. Copy it into a
  plain value at the call site (`[...job.names]`, `rows.map((row) => row.path)`),
  as the transfers do.
- The security model is contextIsolation on, nodeIntegration off, and the preload
  exposes a narrow, explicitly typed surface.
