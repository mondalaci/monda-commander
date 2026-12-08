import dbus from 'dbus-next'
import { IS_LINUX } from '../platform'
import type { MessageBus, Variant as DbusVariant } from 'dbus-next'
import type { PickerMode } from '@shared/portal'
import { openPicker } from './picker'
import {
  parseRequest,
  selectionFor,
  type PlainOptions,
  type PortalSelection
} from './protocol'

/**
 * Monda Commander as the system's file chooser.
 *
 * `xdg-desktop-portal` owns the interface applications talk to; a backend owns
 * one of the `org.freedesktop.impl.portal.*` interfaces and draws the dialog.
 * This is that backend for FileChooser, on the session bus under
 * `org.freedesktop.impl.portal.desktop.monda`, enabled by a `.portal` file and a
 * `portals.conf` entry — see `install.ts` and docs/design.md, "The file picker".
 *
 * The protocol's shape is unusual and worth keeping in mind: the impl's
 * `OpenFile` call is *held open* until the user answers, so its reply is the
 * answer. The portal, meanwhile, exports a Request object the application can
 * Close; that call lands on the impl's own Request object, exported at the same
 * handle path. A Close has to be able to dismiss a dialog that is already up, so
 * this module owns the mapping between the two.
 */

const PORTAL_NAME = 'org.freedesktop.impl.portal.desktop.monda'
const PORTAL_PATH = '/org/freedesktop/portal/desktop'

/** The portal's response codes. */
const RESPONSE_OK = 0
const RESPONSE_CANCELLED = 1
const RESPONSE_ERROR = 2

type Results = Record<string, DbusVariant>
type Reply = [number, Results]

let bus: MessageBus | null = null

/** The exported chooser, so it can be unexported with the object it was exported with. */
let chooser: FileChooser | null = null

/**
 * The per-call Request object. The portal exports its own at the same path for
 * the application; this one is what a Close reaches. `closed` covers the moment
 * between the export and the dialog being up, which a fast Close can land in.
 */
class PortalRequest extends dbus.interface.Interface {
  version = 2
  closed = false
  onClose: (() => void) | null = null

  constructor() {
    super('org.freedesktop.impl.portal.Request')
  }

  Close(): void {
    this.closed = true
    this.onClose?.()
  }
}

PortalRequest.configureMembers({
  methods: { Close: { inSignature: '', outSignature: '' } },
  properties: { version: { signature: 'u', access: 'read' } }
})

class FileChooser extends dbus.interface.Interface {
  constructor() {
    super('org.freedesktop.impl.portal.FileChooser')
  }

  OpenFile(...args: unknown[]): Promise<Reply> {
    return serve('open', args)
  }

  SaveFile(...args: unknown[]): Promise<Reply> {
    return serve('save', args)
  }

  SaveFiles(...args: unknown[]): Promise<Reply> {
    return serve('save-files', args)
  }
}

FileChooser.configureMembers({
  methods: {
    OpenFile: { inSignature: 'osssa{sv}', outSignature: 'ua{sv}' },
    SaveFile: { inSignature: 'osssa{sv}', outSignature: 'ua{sv}' },
    SaveFiles: { inSignature: 'osssa{sv}', outSignature: 'ua{sv}' }
  }
})

/**
 * Own the backend's name and export the interface. Called once the app is ready;
 * a name already taken — another Commander, or a stale one — leaves this one
 * running without the portal, which is exactly what an app that is not the
 * system's picker should do.
 */
export async function startPortalBackend(): Promise<void> {
  if (bus !== null) return
  // xdg-desktop-portal is a D-Bus service, and there is no D-Bus to join on
  // Windows or macOS: the app has no file chooser to answer there, and asking
  // would only log a failed connection on every launch.
  if (!IS_LINUX) return

  let connection: MessageBus
  try {
    connection = dbus.sessionBus()
  } catch (error) {
    console.error('[portal] no session bus:', error)
    return
  }

  try {
    // Exported before the name is asked for: activation hands the caller a name
    // the moment it is owned, and a call that arrives in the instant between
    // owning it and exporting the interface would be answered `UnknownMethod`.
    chooser = new FileChooser()
    connection.export(PORTAL_PATH, chooser)

    const reply = await connection.requestName(
      PORTAL_NAME,
      dbus.NameFlag.ALLOW_REPLACEMENT | dbus.NameFlag.DO_NOT_QUEUE
    )
    if (reply !== dbus.RequestNameReply.PRIMARY_OWNER) {
      connection.unexport(PORTAL_PATH, chooser)
      chooser = null
      connection.disconnect()
      return
    }
    bus = connection
  } catch (error) {
    console.error('[portal] could not become the file-chooser backend:', error)
    chooser = null
    try {
      connection.disconnect()
    } catch {
      // Never up far enough to have anything to close.
    }
  }
}

export function stopPortalBackend(): void {
  if (bus === null) return
  try {
    if (chooser !== null) bus.unexport(PORTAL_PATH, chooser)
  } catch {
    // The name may already be gone; the disconnect below is what matters.
  }
  try {
    bus.disconnect()
  } catch {
    // Same.
  }
  bus = null
  chooser = null
}

interface Call {
  handle: string
  parentWindow: string
  title: string
  options: Record<string, DbusVariant>
}

/**
 * One held-open call: show the dialog, wait for the answer or a Close, and reply
 * in the portal's shapes. The request object is exported before the dialog is
 * asked for, so a Close cannot arrive at a path that does not exist yet.
 */
async function serve(mode: PickerMode, args: unknown[]): Promise<Reply> {
  const call = splitCall(args)
  if (call === null) return [RESPONSE_ERROR, {}]

  const request = parseRequest(mode, call.title, unwrapOptions(call.options))
  const portalRequest = new PortalRequest()

  try {
    bus?.export(call.handle, portalRequest)
  } catch (error) {
    console.error('[portal] could not export the request object', call.handle, error)
    return [RESPONSE_ERROR, {}]
  }

  let picker: ReturnType<typeof openPicker> | null = null
  try {
    picker = openPicker(request, call.parentWindow)
    portalRequest.onClose = () => picker?.cancel()
    if (portalRequest.closed) picker.cancel()

    const answer = await picker.answer
    if (answer === null) return [RESPONSE_CANCELLED, {}]

    const selection = selectionFor(request, answer)
    if (selection.uris.length === 0) return [RESPONSE_CANCELLED, {}]
    return [RESPONSE_OK, resultsFor(selection)]
  } catch (error) {
    console.error('[portal] the file dialog failed:', error)
    return [RESPONSE_ERROR, {}]
  } finally {
    try {
      bus?.unexport(call.handle, portalRequest)
    } catch {
      // Already gone with the connection; nothing left to free.
    }
  }
}

/**
 * The call's arguments, with the `app_id` portal 1.20 added and older ones do
 * not send. Everything after the handle is strings and the options vardict, so
 * the presence of a fourth string is what tells the two shapes apart.
 */
function splitCall(args: unknown[]): Call | null {
  const [first, ...rest] = args
  if (typeof first !== 'string' || !first.startsWith('/')) return null
  const tail = rest.length >= 4 ? rest.slice(1) : rest
  const [parentWindow, title, options] = tail
  return {
    handle: first,
    parentWindow: typeof parentWindow === 'string' ? parentWindow : '',
    title: typeof title === 'string' ? title : '',
    options:
      options !== null && typeof options === 'object'
        ? (options as Record<string, DbusVariant>)
        : {}
  }
}

/** The vardict's values arrive as `Variant`s; the parsing wants plain values. */
function unwrapOptions(options: Record<string, DbusVariant>): PlainOptions {
  const plain: PlainOptions = {}
  for (const [key, value] of Object.entries(options)) {
    plain[key] = value instanceof dbus.Variant ? value.value : value
  }
  return plain
}

function resultsFor(selection: PortalSelection): Results {
  const results: Results = {
    uris: new dbus.Variant('as', selection.uris)
  }
  if (selection.choices.length > 0) {
    results['choices'] = new dbus.Variant('a(ss)', selection.choices)
  }
  if (selection.filter !== null) {
    results['current_filter'] = new dbus.Variant('(sa(us))', [
      selection.filter.name,
      selection.filter.entries.map((entry) => [entry.kind, entry.pattern])
    ])
  }
  return results
}
