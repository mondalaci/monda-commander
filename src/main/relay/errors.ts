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
