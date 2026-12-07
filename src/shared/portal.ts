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
 * The chord that puts the keyboard back in a save dialog's name field: `Alt+N`,
 * the mnemonic a GTK save dialog's field carries. `Down` leaves the field for
 * the listing, so this is the way back without the pointer — and it selects the
 * name, so typing replaces it. Spelled here beside the save chord, and named in
 * the field's hover text rather than drawn on it.
 */
export const PICKER_NAME_KEY = 'KeyN'

/** How the key is written in the dialog's tooltips. */
export const PICKER_NAME_LABEL = 'Alt+N'
