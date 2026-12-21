/**
 * CSV and TSV, as a small spreadsheet document. The parser keeps every field's
 * original raw text and every row's own line terminator, so opening a file and
 * saving one edited cell rewrites only that cell rather than normalizing the
 * whole file: untouched quoting, delimiters and line endings survive a save.
 */

export type SheetFormat = 'csv' | 'tsv'

const SHEET_EXTENSIONS = new Set(['csv', 'tsv'])

/** The sheet family a name belongs to, or null when it is not a sheet. */
export function sheetFormatFor(name: string): SheetFormat | null {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return null
  const extension = name.slice(dot + 1).toLowerCase()
  if (extension === 'csv') return 'csv'
  if (extension === 'tsv') return 'tsv'
  return null
}

/** Whether a name is a CSV or TSV file the app renders as a spreadsheet. */
export function isSheetName(name: string): boolean {
  return SHEET_EXTENSIONS.has(extensionOf(name))
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot + 1).toLowerCase()
}

export interface SheetCell {
  /** The decoded string the grid shows and edits. */
  value: string
  /** The token exactly as it was read, or as it was last encoded. */
  raw: string
  /** Whether the field was written with quotes, so an edit keeps that style. */
  quoted: boolean
  /** Whether the value has changed since the last parse or commit. */
  dirty: boolean
}

export interface SheetRow {
  cells: SheetCell[]
  /** The original terminator after the last cell: `\n`, `\r\n`, `\r` or ''. */
  lineEnd: string
}

export interface SheetDocument {
  /** A UTF-8 byte-order mark, kept at the front of the file. */
  bom: string
  delimiter: string
  /** The line ending new rows and rows split apart are given. */
  eol: string
  rows: SheetRow[]
}

function makeCell(value = '', raw = '', quoted = false, dirty = false): SheetCell {
  return { value, raw, quoted, dirty }
}

/**
 * Sniff the delimiter a CSV uses from its first few records, ignoring
 * separators inside quoted fields. Comma is the default; semicolon and tab are
 * recognized because spreadsheet programs in many locales export CSV with one
 * of those instead.
 */
export function detectDelimiter(text: string): string {
  const candidates = [',', ';', '\t']
  const counts = [0, 0, 0]
  let inQuotes = false
  let records = 0
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? ''
    if (ch === '"') {
      if (inQuotes && body[i + 1] === '"') i += 1
      else inQuotes = !inQuotes
      continue
    }
    if (inQuotes) continue
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && body[i + 1] === '\n') i += 1
      records += 1
      if (records >= 5) break
      continue
    }
    const at = candidates.indexOf(ch)
    if (at >= 0) counts[at] = (counts[at] ?? 0) + 1
  }

  let best = 0
  for (let i = 1; i < counts.length; i += 1) {
    if ((counts[i] ?? 0) > (counts[best] ?? 0)) best = i
  }
  return (counts[best] ?? 0) > 0 ? (candidates[best] ?? ',') : ','
}

/** The delimiter a named file's text should be parsed with. */
export function sheetDelimiterFor(name: string, text: string): string {
  return extensionOf(name) === 'tsv' ? '\t' : detectDelimiter(text)
}

/**
 * Parse CSV-like text into rows of cells. Without an explicit delimiter the
 * delimiter is sniffed; a TSV file should pass `\t` so a value containing a
 * comma is not mistaken for a multi-column record. Parsing is lossless: an
 * untouched document serializes back to the exact bytes it was read from.
 */
export function parseSheet(text: string, delimiter?: string): SheetDocument {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const body = bom === '' ? text : text.slice(1)
  const sep = delimiter ?? detectDelimiter(body)
  const rows: SheetRow[] = []

  let pos = 0
  while (pos < body.length) {
    const row: SheetRow = { cells: [], lineEnd: '' }
    for (;;) {
      const start = pos
      if (body[pos] === '"') {
        pos += 1
        let value = ''
        let closed = false
        while (pos < body.length) {
          const ch = body[pos]
          if (ch === '"') {
            if (body[pos + 1] === '"') {
              value += '"'
              pos += 2
            } else {
              pos += 1
              closed = true
              break
            }
          } else {
            value += ch ?? ''
            pos += 1
          }
        }
        // Nothing after the closing quote is standard CSV, but preserve it
        // rather than dropping bytes a hand-edited file might carry.
        while (
          pos < body.length &&
          body[pos] !== sep &&
          body[pos] !== '\n' &&
          body[pos] !== '\r'
        ) {
          value += body[pos] ?? ''
          pos += 1
        }
        const raw = body.slice(start, pos)
        row.cells.push(makeCell(value, raw, true))
        void closed
      } else {
        while (
          pos < body.length &&
          body[pos] !== sep &&
          body[pos] !== '\n' &&
          body[pos] !== '\r'
        ) {
          pos += 1
        }
        const raw = body.slice(start, pos)
        row.cells.push(makeCell(raw, raw, false))
      }

      if (pos < body.length && body[pos] === sep) {
        pos += 1
        continue
      }
      if (pos < body.length) {
        if (body[pos] === '\r' && body[pos + 1] === '\n') {
          row.lineEnd = '\r\n'
          pos += 2
        } else if (body[pos] === '\n') {
          row.lineEnd = '\n'
          pos += 1
        } else if (body[pos] === '\r') {
          row.lineEnd = '\r'
          pos += 1
        }
      }
      break
    }
    rows.push(row)
  }

  const firstEol = rows.find((row) => row.lineEnd !== '')?.lineEnd ?? '\n'
  return { bom, delimiter: sep, eol: firstEol, rows }
}

function encodeCell(cell: SheetCell, delimiter: string): string {
  if (!cell.dirty) return cell.raw
  const needsQuotes =
    cell.quoted ||
    cell.value.includes(delimiter) ||
    cell.value.includes('"') ||
    cell.value.includes('\n') ||
    cell.value.includes('\r')
  if (!needsQuotes) return cell.value
  return `"${cell.value.replaceAll('"', '""')}"`
}

/** Serialize the document, leaving every untouched token exactly as it came in. */
export function serializeSheet(doc: SheetDocument): string {
  let out = doc.bom
  for (const row of doc.rows) {
    out += row.cells.map((cell) => encodeCell(cell, doc.delimiter)).join(doc.delimiter)
    out += row.lineEnd
  }
  return out
}

/**
 * Make the current values the saved ones: every cell that was edited is
 * re-encoded once and becomes clean, so a later edit preserves the new quoting
 * style too. Call this after a successful save.
 */
export function commitSheet(doc: SheetDocument): void {
  for (const row of doc.rows) {
    for (const cell of row.cells) {
      if (!cell.dirty) continue
      const raw = encodeCell(cell, doc.delimiter)
      cell.raw = raw
      cell.quoted = raw.startsWith('"')
      cell.dirty = false
    }
  }
}

/** The grid's size: at least one row and one column, even for an empty file. */
export function sheetDimensions(doc: SheetDocument): { rows: number; cols: number } {
  let cols = 1
  for (const row of doc.rows) {
    if (row.cells.length > cols) cols = row.cells.length
  }
  return { rows: Math.max(1, doc.rows.length), cols }
}

/** A cell's displayed value, with a missing trailing cell reading as empty. */
export function cellValue(doc: SheetDocument, row: number, col: number): string {
  return doc.rows[row]?.cells[col]?.value ?? ''
}

function ensureRow(doc: SheetDocument, row: number): SheetRow {
  while (doc.rows.length <= row) {
    const last = doc.rows[doc.rows.length - 1]
    if (last !== undefined && last.lineEnd === '') last.lineEnd = doc.eol
    doc.rows.push({ cells: [makeCell()], lineEnd: '' })
  }
  return doc.rows[row]!
}

function ensureCell(row: SheetRow, col: number): SheetCell {
  while (row.cells.length <= col) row.cells.push(makeCell())
  return row.cells[col]!
}

/** Change one cell; answers whether anything actually changed. */
export function setCellValue(
  doc: SheetDocument,
  row: number,
  col: number,
  value: string
): boolean {
  if (row < 0 || col < 0) return false
  if ((doc.rows[row]?.cells[col]?.value ?? '') === value) return false
  const target = ensureCell(ensureRow(doc, row), col)
  target.value = value
  target.dirty = true
  return true
}

/** Add an empty row at the end, answering its index. */
export function appendSheetRow(doc: SheetDocument): number {
  const row = doc.rows.length
  ensureRow(doc, row)
  return row
}

/** Add an empty column at the right edge, answering its index. */
export function appendSheetColumn(doc: SheetDocument): number {
  const { cols } = sheetDimensions(doc)
  if (doc.rows.length === 0) ensureRow(doc, 0)
  for (const row of doc.rows) ensureCell(row, cols)
  return cols
}

/** Delete rows `[from, from + count)`; answers whether any row was removed. */
export function deleteSheetRows(doc: SheetDocument, from: number, count: number): boolean {
  if (from < 0 || count <= 0 || from >= doc.rows.length) return false
  const take = Math.min(count, doc.rows.length - from)
  const reachesEnd = from + take >= doc.rows.length
  const tailLineEnd = doc.rows[doc.rows.length - 1]?.lineEnd ?? ''
  doc.rows.splice(from, take)
  if (reachesEnd && doc.rows.length > 0) {
    doc.rows[doc.rows.length - 1]!.lineEnd = tailLineEnd
  }
  return true
}

/** Delete columns `[from, from + count)` from every row; answers whether any existed. */
export function deleteSheetColumns(doc: SheetDocument, from: number, count: number): boolean {
  const { cols } = sheetDimensions(doc)
  if (from < 0 || count <= 0 || from >= cols) return false
  const take = Math.min(count, cols - from)
  let removed = false
  for (const row of doc.rows) {
    if (from >= row.cells.length) continue
    const removedHere = Math.min(take, row.cells.length - from)
    row.cells.splice(from, removedHere)
    removed = true
    if (row.cells.length === 0) row.cells.push(makeCell())
  }
  return removed
}

/** Spreadsheet column label: 0 → A, 25 → Z, 26 → AA. */
export function columnName(index: number): string {
  let n = index
  let label = ''
  while (n >= 0) {
    label = String.fromCharCode(65 + (n % 26)) + label
    n = Math.floor(n / 26) - 1
  }
  return label
}

/** A rectangular range copied to the clipboard as tab-separated text. */
export function formatTsvRange(
  doc: SheetDocument,
  fromRow: number,
  fromCol: number,
  toRow: number,
  toCol: number
): string {
  const lines: string[] = []
  for (let row = fromRow; row <= toRow; row += 1) {
    const cells: string[] = []
    for (let col = fromCol; col <= toCol; col += 1) {
      const value = cellValue(doc, row, col)
      const needsQuotes = value.includes('\t') || value.includes('\n') || value.includes('\r') || value.includes('"')
      cells.push(needsQuotes ? `"${value.replaceAll('"', '""')}"` : value)
    }
    lines.push(cells.join('\t'))
  }
  return lines.join('\n')
}
