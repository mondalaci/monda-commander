import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendSheetColumn,
  appendSheetRow,
  cellValue,
  columnName,
  commitSheet,
  deleteSheetColumns,
  deleteSheetRows,
  formatTsvRange,
  isSheetName,
  parseSheet,
  serializeSheet,
  setCellValue,
  sheetDelimiterFor,
  sheetDimensions,
  sheetFormatFor
} from '../src/shared/sheet'

test('csv and tsv files are recognized as sheets', () => {
  assert.equal(sheetFormatFor('data.csv'), 'csv')
  assert.equal(sheetFormatFor('data.CSV'), 'csv')
  assert.equal(sheetFormatFor('data.tsv'), 'tsv')
  assert.equal(sheetFormatFor('data.txt'), null)
  assert.equal(sheetFormatFor('csv'), null)
  assert.equal(isSheetName('folder/data.csv'), true)
  assert.equal(isSheetName('folder/data.json'), false)
})

test('parse and serialize are lossless for quoted, multiline and CRLF CSV', () => {
  const text = '\uFEFFname,note,amount\r\n"Smith, John","said ""hi""\nnext line",42\r\nplain,,0\r\n'
  const doc = parseSheet(text)
  assert.equal(doc.delimiter, ',')
  assert.equal(doc.eol, '\r\n')
  assert.equal(cellValue(doc, 0, 0), 'name')
  assert.equal(cellValue(doc, 1, 0), 'Smith, John')
  assert.equal(cellValue(doc, 1, 1), 'said "hi"\nnext line')
  assert.equal(cellValue(doc, 2, 1), '')
  assert.equal(serializeSheet(doc), text)
  assert.equal(sheetDimensions(doc).rows, 3)
  assert.equal(sheetDimensions(doc).cols, 3)
})

test('editing one cell leaves every untouched token and line ending alone', () => {
  const text = 'a,"b,c",d\r\n1,2,3\r\n'
  const doc = parseSheet(text)
  assert.equal(setCellValue(doc, 1, 1, 'changed'), true)
  assert.equal(setCellValue(doc, 1, 1, 'changed'), false)
  assert.equal(serializeSheet(doc), 'a,"b,c",d\r\n1,changed,3\r\n')
  commitSheet(doc)
  assert.equal(serializeSheet(doc), 'a,"b,c",d\r\n1,changed,3\r\n')
  // A quoted cell keeps its quoting style after a commit.
  assert.equal(setCellValue(doc, 0, 1, 'x'), true)
  assert.equal(serializeSheet(doc), 'a,"x",d\r\n1,changed,3\r\n')
})

test('cells needing quotes are quoted and quotes are doubled', () => {
  const doc = parseSheet('a,b\n')
  setCellValue(doc, 0, 0, 'x, y')
  setCellValue(doc, 0, 1, 'say "hi"')
  assert.equal(serializeSheet(doc), '"x, y","say ""hi"""\n')
})

test('semicolon CSV is sniffed and preserved', () => {
  const doc = parseSheet('name;price\napple;1,50\n')
  assert.equal(doc.delimiter, ';')
  assert.equal(cellValue(doc, 1, 1), '1,50')
  setCellValue(doc, 1, 0, 'pear')
  assert.equal(serializeSheet(doc), 'name;price\npear;1,50\n')
})

test('a TSV value containing a comma stays one column', () => {
  const text = 'a\tb\n1,5\t2\n'
  const doc = parseSheet(text, sheetDelimiterFor('data.tsv', text))
  assert.equal(doc.delimiter, '\t')
  assert.equal(cellValue(doc, 1, 0), '1,5')
  assert.equal(serializeSheet(doc), text)
})

test('adding and deleting rows and columns keeps the file well formed', () => {
  const doc = parseSheet('a,b\nc,d\n')
  const newRow = appendSheetRow(doc)
  assert.equal(newRow, 2)
  setCellValue(doc, 2, 0, 'e')
  assert.equal(serializeSheet(doc), 'a,b\nc,d\ne')

  const newCol = appendSheetColumn(doc)
  assert.equal(newCol, 2)
  setCellValue(doc, 0, 2, 'f')
  assert.equal(serializeSheet(doc), 'a,b,f\nc,d,\ne,,')

  assert.equal(deleteSheetColumns(doc, 1, 1), true)
  assert.equal(serializeSheet(doc), 'a,f\nc,\ne,')
  assert.equal(deleteSheetRows(doc, 1, 1), true)
  assert.equal(serializeSheet(doc), 'a,f\ne,')
  assert.equal(deleteSheetRows(doc, 0, 2), true)
  assert.equal(serializeSheet(doc), '')
  assert.deepEqual(sheetDimensions(doc), { rows: 1, cols: 1 })
})

test('editing an empty file starts its first row', () => {
  const doc = parseSheet('')
  assert.deepEqual(sheetDimensions(doc), { rows: 1, cols: 1 })
  setCellValue(doc, 0, 1, 'b')
  assert.equal(serializeSheet(doc), ',b')
})

test('column labels follow the spreadsheet alphabet', () => {
  assert.equal(columnName(0), 'A')
  assert.equal(columnName(25), 'Z')
  assert.equal(columnName(26), 'AA')
  assert.equal(columnName(27), 'AB')
  assert.equal(columnName(701), 'ZZ')
  assert.equal(columnName(702), 'AAA')
})

test('a range copies as TSV with tabs, newlines and quotes escaped', () => {
  const doc = parseSheet('a,"b\tc"\nd,"e\nf"\n')
  assert.equal(formatTsvRange(doc, 0, 0, 1, 1), 'a\t"b\tc"\nd\t"e\nf"')
})
