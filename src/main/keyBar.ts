import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app } from 'electron'

/**
 * Whether the function key bar is shown, kept on disk so the window opens the
 * way it was left: hiding the row is a deliberate answer to a screen that wanted
 * the height, and having it back on the next launch would make the chevron look
 * like it did not stick. It is one state for the whole app — the row belongs to
 * the window, not to a tab — so it lives beside the hide mode and the quick cd
 * list rather than in a workspace.
 */
interface PersistedKeyBar {
  shown: boolean
}

function statePath(): string {
  return join(app.getPath('userData'), 'key-bar.json')
}

/**
 * Whether the row was left showing. Absent or unreadable state answers `true`:
 * a first launch gets the orthodox command row, which is what it is for, and a
 * mangled file should not silently take it away.
 */
export function readKeyBar(): boolean {
  try {
    const parsed = JSON.parse(readFileSync(statePath(), 'utf8')) as Partial<PersistedKeyBar>
    return parsed.shown !== false
  } catch {
    return true
  }
}

export function writeKeyBar(shown: boolean): void {
  try {
    const file = statePath()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ shown }))
  } catch {
    // A preference that cannot be written is not worth failing the press over;
    // the next toggle tries again.
  }
}
