import { basename, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import type {
  PickerAnswer,
  PickerMode,
  PickerRequest,
  PortalChoice,
  PortalChoiceOption,
  PortalFilter,
  PortalFilterEntry
} from '@shared/portal'
import { compileMask } from '@shared/selectMask'

/**
 * The portal's vocabulary in and out — the D-Bus-free half of the backend.
 *
 * `xdg-desktop-portal` hands the backend a vardict of options whose values are
 * `Variant`s (the caller has already unwrapped them into plain values here), with
 * paths as NUL-terminated byte strings. What comes back must be `file://` URIs
 * and the portal's own tuple shapes. Both directions are one-way functions over
 * plain data, so this file has no Electron and no D-Bus in it.
 */

export type PlainOptions = Record<string, unknown>

const DEFAULT_ACCEPT: Record<PickerMode, string> = {
  open: 'Open',
  save: 'Save',
  'save-files': 'Choose'
}

const DEFAULT_TITLE: Record<PickerMode, string> = {
  open: 'Open File',
  save: 'Save File',
  'save-files': 'Choose a Folder'
}

/**
 * A path the portal spells as a byte string: the file system's own encoding,
 * NUL-terminated. A `Buffer` is what dbus-next hands over for `ay`; a plain
 * string is accepted too so the call can be replayed in a test.
 */
export function decodeBytestring(value: unknown): string | null {
  const text =
    typeof value === 'string'
      ? value
      : value instanceof Uint8Array
        ? Buffer.from(value).toString('utf8')
        : null
  if (text === null) return null
  const path = text.replace(/\0+$/, '')
  return path === '' ? null : path
}

/** One dialog's options, as the picker window needs them. */
export function parseRequest(
  mode: PickerMode,
  title: string,
  options: PlainOptions
): PickerRequest {
  const filters = parseFilters(options['filters'])
  const currentFile = decodeBytestring(options['current_file'])
  const currentFolder =
    decodeBytestring(options['current_folder']) ??
    (currentFile === null ? null : dirname(currentFile))
  const name = options['current_name']
  const acceptLabel = options['accept_label']

  return {
    mode,
    title: title === '' ? DEFAULT_TITLE[mode] : title,
    acceptLabel:
      typeof acceptLabel === 'string' && acceptLabel !== ''
        ? acceptLabel.replace(/_/g, '')
        : DEFAULT_ACCEPT[mode],
    multiple: options['multiple'] === true,
    // A `save-files` dialog picks a folder by definition; `open` says so in
    // `directory`, and a save dialog never does.
    directory: mode === 'save-files' ? true : options['directory'] === true,
    filters,
    currentFilter: parseCurrentFilter(options['current_filter'], filters),
    choices: parseChoices(options['choices']),
    currentFolder,
    currentName:
      typeof name === 'string' && name !== ''
        ? name
        : currentFile === null
          ? ''
          : basename(currentFile),
    files: parseFiles(options['files'])
  }
}

/** The answer, in the portal's shapes: URIs, chosen options, the filter used. */
export interface PortalSelection {
  uris: string[]
  choices: Array<[string, string]>
  filter: PortalFilter | null
}

export function selectionFor(request: PickerRequest, answer: PickerAnswer): PortalSelection {
  const choices: Array<[string, string]> = []
  for (const choice of request.choices) {
    const value = answer.choices[choice.id]
    if (typeof value === 'string' && value !== '') choices.push([choice.id, value])
  }
  const chosen = request.filters[answer.filter]
  return {
    uris: answer.paths.map((path) => pathToFileURL(path).href),
    choices,
    filter: chosen ?? null
  }
}

/**
 * Whether a filter hides a name. A filter made only of MIME types hides nothing:
 * mapping a name to a MIME type is a database's job (`xdg-mime`), and the portal
 * spec allows the user to pick a file no filter matches — so the globs decide,
 * and a filter with none of them is the "everything" case.
 */
export function filterAccepts(filter: PortalFilter, name: string): boolean {
  const globs = filter.entries.filter((entry) => entry.kind === 0)
  if (globs.length === 0) return true
  return globs.some((entry) => compileMask(entry.pattern, true)(name))
}

/** Whether a filter is worth applying at all — see `filterAccepts`. */
export function filterHidesAnything(filter: PortalFilter): boolean {
  return filter.entries.some((entry) => entry.kind === 0)
}

function parseFilters(value: unknown): PortalFilter[] {
  if (!Array.isArray(value)) return []
  const filters: PortalFilter[] = []
  for (const item of value) {
    if (!Array.isArray(item) || item.length < 2) continue
    const [name, entries] = item
    if (typeof name !== 'string') continue
    const parsed = parseFilterEntries(entries)
    if (parsed.length > 0) filters.push({ name, entries: parsed })
  }
  return filters
}

function parseFilterEntries(value: unknown): PortalFilterEntry[] {
  if (!Array.isArray(value)) return []
  const entries: PortalFilterEntry[] = []
  for (const item of value) {
    if (!Array.isArray(item) || item.length < 2) continue
    const [kind, pattern] = item
    if (typeof kind !== 'number' || typeof pattern !== 'string') continue
    entries.push({ kind: kind === 1 ? 1 : 0, pattern })
  }
  return entries
}

/**
 * The filter the dialog should start on, as an index into what was offered. The
 * portal may name a filter that is not in the list — the spec allows it to ask
 * for one unconditionally — and there is nothing to select then.
 */
function parseCurrentFilter(value: unknown, filters: PortalFilter[]): number {
  if (!Array.isArray(value) || typeof value[0] !== 'string') return -1
  const name = value[0]
  return filters.findIndex((filter) => filter.name === name)
}

function parseChoices(value: unknown): PortalChoice[] {
  if (!Array.isArray(value)) return []
  const choices: PortalChoice[] = []
  for (const item of value) {
    if (!Array.isArray(item) || item.length < 4) continue
    const [id, label, options, selected] = item
    if (typeof id !== 'string' || typeof label !== 'string') continue
    choices.push({
      id,
      label,
      options: parseChoiceOptions(options),
      selected: typeof selected === 'string' ? selected : ''
    })
  }
  return choices
}

function parseChoiceOptions(value: unknown): PortalChoiceOption[] {
  if (!Array.isArray(value)) return []
  const options: PortalChoiceOption[] = []
  for (const item of value) {
    if (!Array.isArray(item) || item.length < 2) continue
    const [id, label] = item
    if (typeof id !== 'string' || typeof label !== 'string') continue
    options.push({ id, label })
  }
  return options
}

/** The names a `save-files` dialog will land in the folder it picks. */
function parseFiles(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const files: string[] = []
  for (const item of value) {
    const name = decodeBytestring(item)
    if (name !== null) files.push(name)
  }
  return files
}
