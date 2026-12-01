/**
 * A launch failure that asking again cannot fix.
 *
 * `TargetConnection` re-dials with a backoff on any launch error, which is right
 * for everything the network does. But one failure is the app's own: the relay
 * binary this build would install is not the protocol it speaks (a
 * `RELAY_VERSION` bump without `npm run build:relay`, or a packaged app whose
 * bundled binary was left behind). Retrying that re-uploads the same wrong binary
 * — 4 MB every ten seconds — and never succeeds, so the connection is told to
 * stop rather than loop, and the message names the cause. A user gesture still
 * retries: the next request launches again.
 */
export class PermanentRelayError extends Error {
  readonly permanent = true

  constructor(message: string) {
    super(message)
    this.name = 'PermanentRelayError'
  }
}

/**
 * A launch that stopped for the user to answer, rather than for the machine to.
 *
 * The privileged relay is started through `pkexec`, and polkit asks for a
 * password in the session's own dialog. A dialog that was dismissed — or given
 * the wrong password until polkit gave up — is a decision, so re-dialling does
 * not retry anything: it puts the same dialog back on screen. Left to the
 * ordinary reconnect that is worse than annoying, because it is not the user who
 * asks: a shell's one-second state poll, or a tab being closed (which kills its
 * shell), raises a fresh password dialog each time, and a password nobody knows
 * becomes a prompt that cannot be got rid of.
 *
 * So the connection holds the failure — every request refuses with this message
 * instead of launching — until `retry()` says the user asked. See docs/design.md,
 * "Root asks once, and only when asked".
 */
export class UserDecisionError extends PermanentRelayError {
  constructor(message: string) {
    super(message)
    this.name = 'UserDecisionError'
  }
}
