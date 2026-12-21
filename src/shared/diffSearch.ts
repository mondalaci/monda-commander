/**
 * Matching one line of text with the find widget's options. The inline diff's
 * removed lines are not part of the editor's model, so the viewer searches them
 * itself; keeping the matcher pure and shared makes its rules plain and lets the
 * tests exercise them without an editor.
 */
export interface MatchBounds {
  start: number
  end: number
}

export interface TextMatchOptions {
  isRegex: boolean
  matchCase: boolean
  wholeWord: boolean
  wordSeparators: string | null
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isWordSeparatorChar(char: string, separators: string | null): boolean {
  if (char === '') return true
  if (separators !== null) return /\s/.test(char) || separators.includes(char)
  return !/[A-Za-z0-9_]/.test(char)
}

/**
 * Every non-empty match of `query` in `text` under the find widget's options.
 * An invalid regular expression yields no matches, exactly as Monaco's find
 * shows no results for one.
 */
export function findTextMatches(
  text: string,
  query: string,
  options: TextMatchOptions
): MatchBounds[] {
  if (query === '') return []

  let expression: RegExp
  try {
    expression = new RegExp(
      options.isRegex ? query : escapeRegExp(query),
      options.matchCase ? 'g' : 'gi'
    )
  } catch {
    return []
  }

  const matches: MatchBounds[] = []
  let match: RegExpExecArray | null
  while ((match = expression.exec(text)) !== null) {
    if (match[0].length === 0) {
      // A zero-length regular expression match would spin forever; Monaco's
      // find skips them too.
      expression.lastIndex += 1
      continue
    }

    const start = match.index
    const end = start + match[0].length
    if (options.wholeWord) {
      const before = start > 0 ? (text[start - 1] ?? '') : ''
      const after = end < text.length ? (text[end] ?? '') : ''
      const wordBefore = !isWordSeparatorChar(before, options.wordSeparators)
      const wordAfter = !isWordSeparatorChar(after, options.wordSeparators)
      if (wordBefore || wordAfter) continue
    }
    matches.push({ start, end })
  }

  return matches
}
