/**
 * A `*` in a transfer destination's last component is a *mask*, not a name: it
 * stands for the source entry's own name, so `*.backup` copies `report.pdf` to
 * `report.pdf.backup`. This is the mask Midnight Commander and Double Commander
 * put in the same field, and it is the one way a single F5/F6 renames several
 * entries at once — every other destination names one entry (a rename) or one
 * folder to copy into.
 *
 * Only the last component is read: `../backups/*.old` is the folder `../backups`
 * with a mask for the name, while a `*` in a parent directory is a literal path
 * character, as it always was. A destination that ends in a separator asks for a
 * folder by name, so nothing in it is a mask either.
 */

/** The mask a destination's last component asks for, or null for a plain name. */
export function destinationPattern(name: string): string | null {
  return name.includes('*') ? name : null
}

/**
 * The name an entry takes at the destination: every `*` in the mask is replaced
 * with the source's own name (`report.pdf` + `*.backup` = `report.pdf.backup`).
 * The name is used whole, extension and all, because a mask appends to what the
 * entry already is rather than replacing any part of it.
 */
export function patternedName(pattern: string, sourceName: string): string {
  return pattern.split('*').join(sourceName)
}
