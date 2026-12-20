/**
 * The file dialog another application asks Monda Commander to show, and the
 * answer it gets back.
 *
 * The request arrives on the session bus: `xdg-desktop-portal` receives
 * `org.freedesktop.portal.FileChooser` from an app (a GTK app forced through the
 * portal, a Qt one, a sandboxed one) and forwards it to this backend, which is
 * `org.freedesktop.impl.portal.FileChooser`. The portal's own vocabulary is
 * D-Bus-shaped — a vardict of options, byte strings for paths, `(name,
 * [(type, pattern)])` filters — so `src/main/portal/protocol.ts` translates it
 * into the plain values below, and back. Nothing in the renderer ever sees a
 * `Variant`.
 *
 * See docs/design.md, "The file picker", for why it is a window of its own and
 * why the pane it hosts is always the local machine's.
 */

import { compileMask } from './selectMask'

/** Which of the portal's three calls asked for the dialog. */
export type PickerMode = 'open' | 'save' | 'save-files'

/**
 * One line of a filter: a glob (`*.png`) or a MIME type (`image/png`, with `*`
 * allowed in the subtype). Patterns are case-sensitive, as the portal spec says.
 */
export interface PortalFilterEntry {
  kind: 0 | 1
  pattern: string
}

/** A filter as the dialog offers it: a name and the patterns it stands for. */
export interface PortalFilter {
  name: string
  entries: PortalFilterEntry[]
}

export interface PortalChoiceOption {
  id: string
  label: string
}

/**
 * A combo box the asking app put in the dialog — an encoding, an "open as".
 * The app reads the chosen option back as `choices[id]`. An empty `options`
 * list is the portal's spelling of a checkbox: "true"/"false" are its values.
 */
export interface PortalChoice {
  id: string
  label: string
  options: PortalChoiceOption[]
  /** The option id to start on, or '' to let the dialog decide. */
  selected: string
}

/** Everything the picker window needs to show one dialog. */
export interface PickerRequest {
  mode: PickerMode
  title: string
  /** The accept button's label, as the asking app spelled it. */
  acceptLabel: string
  multiple: boolean
  /** The portal's `directory`: the user picks a folder rather than a file. */
  directory: boolean
  filters: PortalFilter[]
  /** Index into `filters` to start on, or -1 for none. */
  currentFilter: number
  choices: PortalChoice[]
  /** The folder to open at, or null for the one used last. */
  currentFolder: string | null
  /** The name a save dialog starts with. */
  currentName: string
  /** The names a `save-files` dialog will land in the chosen folder. */
  files: string[]
}

/**
 * What the user chose. `paths` are absolute paths on this machine — the picker
 * is local-only, because the app that asked can only open a local file — and
 * main turns them into the `file://` URIs the portal wants.
 */
export interface PickerAnswer {
  paths: string[]
  /** The chosen option per `PortalChoice.id`. */
  choices: Record<string, string>
  /** The filter the answer was made under, as an index into `filters`, or -1. */
  filter: number
}

/**
 * The chord that answers a save dialog from anywhere in it: `Ctrl+S`, the
 * keyboard half of the dialog's accept button. `Enter` is the same answer in the
 * name field, but the field is not always where the keyboard is — from the
 * listing `Enter` names the row — so a save needs a key that means the save
 * wherever the keyboard happens to be. Spelled here so the handler and the
 * button's hover text cannot disagree, as `shared/transfer.ts` spells its chord.
 *
 * The dialog draws no key-cap chips: each control's tooltip names its own chord.
 */
export const PICKER_SAVE_KEY = 'KeyS'

/** How the key is written in the dialog's tooltips. */
export const PICKER_SAVE_LABEL = 'Ctrl+S'

/**
 * The chord that answers an open (or choose-folder) dialog from anywhere in it:
 * `Alt+O`, the Open button's own mnemonic. `Enter` answers a file row and
 * descends a folder, but a directory request, a marked set or a save-files
 * request needs the accept button to have a key of its own, exactly as Save does
 * with `Ctrl+S`. The picker has no other pane for the workspace's `Alt+O`
 * (PanelOtherCd) to mean anything on. Spelled here so the handler and the
 * button's hover text cannot disagree.
 */
export const PICKER_OPEN_KEY = 'KeyO'

/** How the key is written in the dialog's tooltips. */
export const PICKER_OPEN_LABEL = 'Alt+O'

/**
 * The chord that puts the keyboard back in a save dialog's name field: `Alt+N`,
 * the mnemonic a GTK save dialog's field carries. `Down` leaves the field for
 * the listing, so this is the way back without the pointer — and it selects the
 * name, so typing replaces it. Spelled here beside the save chord, and named in
 * the field's hover text rather than drawn on it.
 */
export const PICKER_NAME_KEY = 'KeyN'

/** How the key is written in the dialog's tooltips. */
export const PICKER_NAME_LABEL = 'Alt+N'

/**
 * The chord that opens (or returns to) a request's file-type field: `Alt+F`,
 * the file-type field's own door from anywhere in the dialog. It is spelled here
 * beside the save and name chords so the handler and the field's hover text
 * cannot disagree.
 */
export const PICKER_FILTER_KEY = 'KeyF'

/** How the key is written in the dialog's tooltips. */
export const PICKER_FILTER_LABEL = 'Alt+F'

/**
 * Whether a file-type option matches an incremental-search query: every
 * whitespace-separated term, case-insensitively, somewhere in the option's
 * label. An empty query matches everything, so the list starts whole and narrows
 * with each keystroke.
 */
export function filterMatchesQuery(label: string, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return true
  const haystack = label.toLowerCase()
  return terms.every((term) => haystack.includes(term))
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

/**
 * The extension a filter's simple glob spells, dot included (`*.step` ->
 * `.step`, and `.tar.gz` for a compound one), or null when none of its entries
 * is a simple suffix glob. It is what a save dialog's name follows when the
 * user picks another format; a MIME-only filter or a wildcard with no fixed
 * suffix leaves the name alone.
 */
export function filterExtension(filter: PortalFilter): string | null {
  for (const entry of filter.entries) {
    if (entry.kind !== 0) continue
    const pattern = entry.pattern.trim()
    if (/^\*\.[^*?\[\]\\/\s]+$/.test(pattern)) return pattern.slice(1)
  }
  return null
}

/**
 * A filename with its trailing extension replaced by `extension` (dot
 * included), or the extension appended when the name has none. A dotfile's
 * leading dot is part of its name rather than an extension, and a separator
 * that slipped into a typed name does not count as a dot.
 */
export function withExtension(name: string, extension: string): string {
  const trimmed = name.trim()
  if (trimmed === '') return name
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const dot = trimmed.lastIndexOf('.')
  if (dot > slash + 1) return `${trimmed.slice(0, dot)}${extension}`
  return `${trimmed}${extension}`
}
