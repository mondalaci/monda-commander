import * as path from 'node:path'
import { app } from 'electron'

/**
 * The protocol version the app and the relay must agree on — the relay's own
 * `relayVersion` in `relay/main.go` is the other half of the pair. A remote relay
 * whose `--version` answers anything else is replaced before the connection opens
 * (see deploy.ts), so a stale relay from an earlier build is never talked to with
 * a newer protocol; adding an operation to the protocol is what bumps it, and so
 * is a change to what an existing answer means — a daemon that read `/proc` of a
 * multiplexer's client, and so reported a directory that never moved, must not
 * survive an app that asks the multiplexer instead — and so is a change to what a
 * request *takes*: the hide writes take a list of names now, and a daemon that
 * read a single one would answer about the wrong call.
 */
export const RELAY_VERSION = 27

/**
 * The relay binary's location. Root needs an absolute path (pkexec does not do a
 * shell's PATH lookup), so the packaged resources directory is its home; a dev
 * run falls back to the repo's `resources/`, and `MONDA_RELAY` overrides both.
 */
export function relayBinaryPath(): string {
  if (process.env.MONDA_RELAY) return process.env.MONDA_RELAY
  if (app.isPackaged) return path.join(process.resourcesPath, 'monda-relay')
  return path.join(app.getAppPath(), 'resources', 'monda-relay')
}
