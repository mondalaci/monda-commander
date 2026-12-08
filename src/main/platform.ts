import { constants as fsConstants } from 'node:fs'

/**
 * The platform facts main and the renderer act on, in one place. The app was
 * written on Linux and its Linux answers are the ones every feature was built
 * against, so the places that differ name themselves here rather than asking
 * `process.platform` in a dozen files (see docs/platforms.md).
 */

export const IS_LINUX = process.platform === 'linux'
export const IS_MAC = process.platform === 'darwin'
export const IS_WINDOWS = process.platform === 'win32'

/**
 * How a file is opened for reading, as the flags `node:fs` takes.
 *
 * `O_NONBLOCK` is the half that matters: without it the `open` of a FIFO blocks
 * until a writer appears, and every read in main — the viewer, an image header,
 * a document — opens a path the user pointed at before it knows what is there.
 * Windows has neither FIFOs at a path nor an `O_NONBLOCK` to ask with, so it is
 * asked for a plain read.
 */
export const READ_OPEN_FLAGS: string | number = IS_WINDOWS
  ? 'r'
  : fsConstants.O_RDONLY | fsConstants.O_NONBLOCK

/**
 * Whether a target other than this machine can be reached at all. The relay is a
 * Unix program (ptys, `/proc`, `syscall.Stat_t`) that is compiled here and
 * uploaded to the host, so the only build that carries one for a Linux host is
 * the Linux one: a Mac's relay would be a Mach-O binary and a Windows build has
 * none at all. A Mac therefore browses this machine and nothing else until the
 * Linux relays are bundled beside it (see docs/platforms.md).
 */
export const HAS_RELAY = IS_LINUX
