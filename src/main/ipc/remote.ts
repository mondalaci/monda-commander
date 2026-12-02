import { ipcMain, webContents } from 'electron'
import { targetRegistry } from '../relay/registry'
import { openRemoteCopy } from '../openRemote'
import type { RelayProgress } from '@shared/api'
import type { Target } from '@shared/target'

/**
 * The renderer's door to the targets and their relays. One generic request
 * channel rather than one handler per operation: the relay's protocol is the
 * operation table, so adding an operation means teaching the relay and the
 * target API wrapper, not wiring another `ipcMain.handle`.
 *
 * Events are broadcast to every window with the target's id attached, so a pane
 * or a shell filters for the connection it belongs to.
 */

export function registerRemoteHandlers(): void {
  targetRegistry.setEventSink((targetId, event) => {
    for (const contents of webContents.getAllWebContents()) {
      if (contents.isDestroyed()) continue
      contents.send('remote:event', { targetId, ...event })
    }
  })

  ipcMain.handle('targets:list', () => targetRegistry.list())

  ipcMain.handle('targets:add', (event, input: { user: string; host: string; port?: number; relayPath?: string }) =>
    targetRegistry.add(input, (progress: RelayProgress) => {
      if (!event.sender.isDestroyed()) event.sender.send('targets:progress', progress)
    })
  )

  ipcMain.handle('targets:remove', (_event, id: string) => targetRegistry.remove(id))

  // A failure that was waiting on the user — the privileged relay's authorisation
  // — is never retried by the app itself. This is the gesture that asks again,
  // and it is what puts the system's password dialog back up.
  ipcMain.handle('remote:retry', (_event, targetId: string) => targetRegistry.retry(targetId))

  // A relay target has no desktop of ours, so "open" is a copy in main: the bytes
  // come over the same connection and the system opens the local copy. Progress
  // is a target event, keyed by the remote path, so the pane's own row can draw
  // it — and so a second window or pane does not mistake it for its own.
  ipcMain.handle('remote:open-copy', (event, targetId: string, path: string) => {
    if (typeof targetId !== 'string' || typeof path !== 'string') {
      return Promise.resolve('The file could not be opened')
    }
    return openRemoteCopy(targetId, path, (loaded, total) => {
      if (event.sender.isDestroyed()) return
      event.sender.send('remote:event', {
        targetId,
        type: 'open:progress',
        path,
        loaded,
        total
      })
    })
  })

  ipcMain.handle(
    'remote:request',
    async (
      _event,
      targetId: string,
      op: string,
      args: Record<string, unknown>,
      blob?: Uint8Array
    ) => {
      try {
        const response = await targetRegistry.request(
          targetId,
          op,
          args,
          blob ? Buffer.from(blob) : undefined
        )
        return {
          ok: response.ok,
          ...(response.data !== undefined ? { data: response.data } : {}),
          ...(response.error ? { error: response.error } : {}),
          ...(response.blob ? { blob: new Uint8Array(response.blob) } : {})
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Could not reach the target'
        return { ok: false, error: { code: 'ECONNECT', message } }
      }
    }
  )
}

export type RemoteTarget = Target
