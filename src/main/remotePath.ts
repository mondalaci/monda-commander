/**
 * The small path rules shared by the things main fetches from a relay: a copy to
 * open locally, and the copies poppler and the model reader work on. A target
 * spells its paths its own way, but the local side needs one filename that is
 * safe and still says what it is.
 */

/** The last path component, whether the target spells its paths with / or \. */
export function remoteBaseName(target: string): string {
  const parts = target.split(/[\\/]/)
  const last = parts[parts.length - 1] ?? ''
  const clean = last.replace(/[\u0000-\u001f]/g, '').replace(/^\.+$/, '').trim()
  return clean === '' ? 'file' : clean
}

/** Trim a name to a sane filename length while keeping its extension. */
export function shortenName(name: string): string {
  if (Buffer.byteLength(name, 'utf8') <= 200) return name
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot) : ''
  const room = Math.max(1, 200 - Buffer.byteLength(extension, 'utf8'))
  return name.slice(0, room) + extension
}

/** A target id is already tame; this is the boundary that knows it is a directory. */
export function safeTargetSegment(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9@._-]/g, '_').slice(0, 80)
  return safe === '' || safe === '.' || safe === '..' ? 'target' : safe
}
