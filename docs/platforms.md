# Other platforms

Commander was written on Linux, for Linux; macOS and Windows are now ports rather
than accidents — the app runs natively on both, and neither laptop needs a build
chain to try it, because every artifact is built in CI on the platform it runs
on.

## Getting a build onto the laptop

`.github/workflows/build.yml` runs four jobs — `linux-x64` (Ubuntu 22.04, so an
AppImage does not demand a newer glibc than a release should), `windows-x64`,
`mac-arm64` and `mac-x64`. Each one runs on its own platform because two pieces
are native: `node-pty` (whose prebuilds differ per OS and arch, and which is
rebuilt against the Electron of the machine) and the relay (a Go binary of the
machine that will run it). Electron-builder refuses the shortcut outright —
`npm run dist:win` on a Linux box stops with `node-gyp does not support
cross-compiling native modules from source`.

Run it by hand (**Actions → Build → Run workflow**) or push a tag (`v0.1.0`), then
either open the run's page and download the artifact, or from a machine with `gh`:

```bash
gh run list   --repo mondalaci/monda-commander --limit 1
gh run download <run-id> --repo mondalaci/monda-commander -n mac-arm64
```

Six artifacts, one thing each:

| artifact | what is in it |
| --- | --- |
| `windows-x64` | the unpacked app — `Monda Commander.exe` beside its DLLs |
| `windows-x64-installer` | `monda-commander-0.1.0-win-x64.exe` (NSIS, per-user) |
| `mac-arm64` / `mac-x64` | `monda-commander-0.1.0-mac-arm64.dmg` / `…-mac-x64.dmg` |
| `linux-x64-appimage` | `monda-commander-0.1.0-linux-x86_64.AppImage` |
| `linux-x64-deb` | `monda-commander-0.1.0-linux-amd64.deb` |

Nothing is zipped twice. An artifact is a zip on the wire — a browser download
always wraps it once — and `gh run download` unpacks it on the way, so what lands
is the final file or folder. The Windows folder is only shippable that way because
an artifact stores every file as `644` and Windows does not care; a `.app` cannot
be shippable that way at all (the exec bits and the framework symlinks are lost,
and the code signature with them), which is why the Mac artifact is the disk
image. Which Mac one is wanted is `uname -m`: `arm64` for Apple Silicon, `x86_64`
for an Intel MacBook.

## Public downloads

An artifact is a run's private-ish copy: GitHub answers its zip only to a
signed-in account, whatever the repository's visibility (`…/artifacts/<id>/zip`
is a `401` without a token), and it expires — 90 days by default. So the artifacts
above are for whoever has an account and a token; a build the world can fetch is a
**release**.

Pushing a `v*` tag (say `v0.1.0`) builds everything and then, once the four jobs
are green, publishes a release named after the tag:

- `monda-commander-<version>-win-x64.exe` — the NSIS installer
- `monda-commander-<version>-mac-arm64.dmg`, `…-mac-x64.dmg`
- `monda-commander-<version>-linux-x86_64.AppImage`, `…-linux-amd64.deb`

```bash
git tag v0.1.0 && git push origin v0.1.0
```

Those are plain URLs, no login, no expiry. The Windows *unpacked tree* stays an
artifact: a release holds files, and two hundred of them is not a better download
than the installer.

## Running it

### macOS

A build made by the workflow's Mac jobs is signed with a Developer ID and
notarized, so a release opens like any other Mac app: drag it to `/Applications`
and run it. `xattr` is needed only for a build that came without those secrets —
a fork's, or one made before they were added — because that build is ad-hoc
signed and a browser download carries the quarantine flag Gatekeeper refuses.
Clear the flag; it is done once per download:

```bash
open monda-commander-0.1.0-mac-arm64.dmg
# drag Monda Commander to /Applications, then:
xattr -dr com.apple.quarantine "/Applications/Monda Commander.app"
open "/Applications/Monda Commander.app"
```

(macOS 15 removed the right-click → *Open* bypass for quarantined apps; *System
Settings → Privacy & Security → Open Anyway* is the pointer route to the same
thing.)

#### Signing and notarizing

Getting a download past Gatekeeper takes two independent things — a Developer ID
certificate to sign the bundle, and an Apple credential to have it notarized — so
both halves are repository secrets, read by the `Package (macOS)` step of
`.github/workflows/build.yml`:

| secret | what it is |
| --- | --- |
| `MAC_CERTIFICATE` | a **Developer ID Application** certificate, base64 `.p12` |
| `MAC_CERTIFICATE_PASSWORD` | the `.p12`'s own password |
| `APPLE_ID` | the Apple developer account's address |
| `APPLE_ID_PASS` | an app-specific password for it (appleid.apple.com → *Sign-In and Security*) |
| `APPLE_TEAM_ID` | the team the certificate belongs to, 10 characters |

A Developer ID certificate belongs to a team, not to an app, so the one already
behind UHK Agent signs this too. Export it from Keychain Access (*My Certificates
→ Developer ID Application → Export…*, as a `.p12` with a password) and put it in
the form `CSC_LINK` takes:

```bash
base64 -i DeveloperIDApplication.p12 | pbcopy   # → MAC_CERTIFICATE
security find-identity -v -p codesigning        # the name, and the team id in (…)
```

Then the build signs the bundle with the hardened runtime and
`build/entitlements.mac.plist`, and electron-builder notarizes it with Apple's
`notarytool` and staples the ticket to the `.app` before the disk image is made.
Nothing else is needed: the secrets' presence *is* the switch, which is why
`electron-builder.yml` carries no `notarize:` key — that option can only turn
notarization off, while an absent credential already skips it. (electron-builder
also takes an App Store Connect API key — `APPLE_API_KEY`, `APPLE_API_KEY_ID`,
`APPLE_API_ISSUER` — which is the safer credential of the two, but the key is a
file path, so the job would have to write the `.p8` out first.)

What the signature buys is the first launch: without one, macOS 15 says *Apple
could not verify "Monda Commander" is free of malware*, and the only ways past it
are the `xattr` line above or *Privacy & Security → Open Anyway*. The `.dmg`
itself is not notarized — the `.app` inside it is, and that is what Gatekeeper
judges; the ticket is stapled, so a mounted copy opens offline too. To check a
build by hand on a Mac:

```bash
codesign -dv --verbose=4 "/Applications/Monda Commander.app"   # who signed it
spctl -a -vvv -t exec "/Applications/Monda Commander.app"      # notarized & accepted
```

### Windows

The `windows-x64` artifact *is* the app: unzip the artifact once (or let `gh`
do it) and run `Monda Commander.exe` from that folder — no install, no inner
archive. The `windows-x64-installer` artifact is the alternative, which installs
per-user under `%LOCALAPPDATA%\Programs` and needs no administrator. Neither is
code signed, so SmartScreen says *Windows protected your PC*: **More info → Run
anyway**.

### Linux

The AppImage is a plain file, but an artifact does not carry its mode bit, so it
needs `chmod +x` once; the `.deb` installs as any other.

## What the ports do differently

**The shell's state** is the one piece that is a platform's own. The panel follows
the shell's directory, and the terminal knows when a command is running, through
`src/main/shellState.ts`: Linux reads the child's `cwd` and the terminal's
foreground process group out of `/proc`; macOS asks the same two questions of
`ps -o tpgid=` (per poll) and `lsof -d cwd` (cached for a second, since it is the
expensive one). Windows has no `/proc` and no way to read a console's foreground
process group, so it reports `sync: false` — the pane does not type its directory
into the prompt, and the terminal draws no busy rule, rather than acting on an
answer nobody gave. Everything else in the terminal works: real ptys through
ConPTY, the shell being `%COMSPEC%` (override with `MONDA_SHELL`).

**macOS's PATH** is the Finder's, not the user's: launchd hands a GUI app
`/usr/bin:/bin:/usr/sbin:/sbin`, which holds none of git, ffmpeg, poppler, 7z or
FreeCAD for anyone who installed them with Homebrew. So at startup the app asks
the user's login shell for its PATH (`src/main/loginPath.ts`) and runs the
terminal's shell as a login shell (`$SHELL -l`) — the way Terminal itself does.
Linux and Windows inherit a PATH that is already the user's.

**Mounts** are read from `/proc/self/mountinfo` on Linux, from `mount` on macOS
(the first ` on ` and the last ` (` delimit a line), and from the drive letters on
Windows — a letter that answers `statfs` is a drive. The occupancy chip's own
meter is a single `statfs` everywhere.

**What counts as a program** is the platform's: an exec bit plus a name the icon
table does not recognize as data on Unix (an interpreted script's name — `.mjs`,
`.py` — is the exception, since the exec bit turns its source into a program), and
on Windows a name in PATHEXT
(`exe`, `com`, `bat`, `cmd`, `msi`) — there is no exec bit there. Windows does not
run it from the command line either: `shouldExecute` is false and the system opens
the file, which is what ShellExecute does with a program there anyway. The green
name still says what will happen.

**Quoting** follows the shell: `src/renderer/src/lib/quote.ts` writes POSIX single
quotes, or double quotes for `%COMSPEC%`. A Windows path is never typed into a
prompt by the app (the shell sync is off), so this is the paste gestures' own.

**The portal and the privileged target are Linux's.** The file-chooser backend is
a D-Bus service and `root@localhost` is `pkexec`; neither has a counterpart worth
faking, so the backend is not started elsewhere and the picker is not offered.

**Remote hosts are refused off Linux, on purpose.** A host is reached by
uploading the relay to it, and the relay is a Go binary of the machine that runs
it — a macOS build's is Mach-O, and a Windows build has none at all (its ptys,
`/proc` and `syscall` layer do not compile there). So `window.mc.targets.add`
answers with that reason on both, and a saved target is refused instead of
re-dialling for ever. Closing the gap means bundling Linux relays
(`amd64`/`arm64`) beside the Mac and Windows builds and asking the host's
`uname -m` during the connect — a follow-up, not a build setting.

## External tools

Archives (7z), video transcoding and clip posters (ffmpeg), PDFs (poppler's
`pdfinfo`/`pdftocairo`), CAD documents (FreeCAD) and git are each probed once and
stand down if absent — a missing tool costs that feature, never a crash. On
macOS, `brew install p7zip ffmpeg poppler freecad` (and `git` with the Xcode
command line tools) is all of it; on Windows, put 7-Zip, ffmpeg and poppler on
`PATH` (or name them with `MC_7Z`, `MC_FFMPEG`, `MC_PDFTOCAIRO`, `MC_PDFINFO`,
`MC_FREECAD`) and the corresponding features appear.

## Building on a machine that does have the chain

`npm run dist:mac` and `npm run dist:win` build on that machine, and
`npm run dist:linux` on this one, which is also the only one that builds the
relay. They are the same steps the workflow runs, by hand.
