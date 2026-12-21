import type { McGitApi, McFsApi, McPtyApi, McQuickCdApi, RelayProgress, RelayStatus } from './api'

/**
 * Where a pane's files live. The tab is one connection — its shell and, by
 * default, both panes are on `target` — but a pane can be pointed at another
 * target, which is how a local folder and a host's are compared side by side
 * (see docs/design.md, "The foreign pane").
 *
 * `local` runs in main as it always has. `root` and `ssh` run through the relay
 * (see "One protocol, three transports"); the relay is launched differently —
 * pkexec plus polkit for root, ssh for a remote host — but speaks the same
 * protocol over the same frames.
 */
export type TargetKind = 'local' | 'root' | 'ssh'

export interface Target {
  id: string
  kind: TargetKind
  user: string
  host: string
  port?: number
  /** Overrides the relay's path on a remote host; defaults to `$XDG_DATA_HOME/monda/monda-relay`. */
  relayPath?: string
}

/** The API a workspace uses. Shaped like `McApi`, scoped to one target. */
export interface TargetApi {
  target: Target
  fs: McFsApi
  pty: McPtyApi
  git: McGitApi
  /**
   * This target's quick cd bookmarks. A bookmark is a path on this machine as
   * this user sees it, so the list lives with the target: local in the app's
   * `userData`, a relay target in `~/.config/monda/quick-cd.json` on the host.
   * A remote pane's `~` labels and edits therefore never touch another host's
   * list, even when the paths read the same.
   */
  quickCd: McQuickCdApi
  /**
   * The stages of this target's relay coming up — contacting the host, installing
   * the relay, starting and verifying it — each with how far through the connect
   * it sits. A no-op for a local target, which has no relay to wait for. A pane
   * subscribes for the length of its first listing, so a slow remote connect is a
   * labelled, determinate bar instead of a blank list.
   */
  onProgress(handler: (progress: RelayProgress) => void): () => void
  /**
   * The connection's own state — up for the first time, dropped and being
   * re-established, back. A pane re-lists and re-watches when it hears the link
   * return, and paints the `reconnecting` state in its title while it waits. A
   * no-op for a local target, which has no link to lose.
   */
  onStatus(handler: (status: RelayStatus) => void): () => void
  /**
   * Ask a connection that stopped for the user's answer to dial again — a root
   * target whose authorisation was dismissed. It is a user gesture's call, not a
   * recovery the app makes on its own: the privileged launch is what puts the
   * system's password dialog up, so the app waits to be asked. Resolves once the
   * connection has been told, so the read that follows is the retry's, not the
   * one it raced. A no-op for a local target.
   */
  retry(): Promise<void>
}

/** `user@host`, the way a tab names the connection it is on. */
export function targetLabel(target: Target): string {
  const port = target.port && target.port !== 22 ? `:${target.port}` : ''
  return `${target.user}@${target.host}${port}`
}

/**
 * The short name a *pane's* host is drawn with, in the pane title. A local target
 * is `local` rather than `user@localhost`: the machine the app is on is the one
 * thing that needs no address.
 */
export function targetHostLabel(target: Target): string {
  return target.kind === 'local' ? 'local' : targetLabel(target)
}

/** The default local target, filled in by main once it knows the user. */
export const LOCAL_TARGET_ID = 'local'
export const ROOT_TARGET_ID = 'root'
