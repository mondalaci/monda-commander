/**
 * Node cannot resolve the two things the app's TypeScript sources rely on: the
 * `@shared/*` alias electron-vite configures, and extensionless relative imports
 * (the bundler adds the `.ts`). This hook answers both, so `node --test` can load
 * the main-process modules as they are — no build step, no compiler, nothing that
 * could disagree with what the app actually runs.
 *
 * Node 22 strips the types by itself, so a module here is the app's own source.
 */
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SRC = fileURLToPath(new URL('../../src/', import.meta.url))

function firstFile(candidates) {
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile()
    } catch {
      return false
    }
  })
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@shared/')) {
      const base = path.join(SRC, 'shared', specifier.slice('@shared/'.length))
      const found = firstFile([`${base}.ts`, path.join(base, 'index.ts')])
      if (found !== undefined) return { url: pathToFileURL(found).href, shortCircuit: true }
    }

    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
      const url = new URL(specifier, context.parentURL)
      if (url.protocol === 'file:') {
        const base = fileURLToPath(url)
        const found = firstFile([base, `${base}.ts`, path.join(base, 'index.ts')])
        if (found !== undefined) return { url: pathToFileURL(found).href, shortCircuit: true }
      }
    }

    return nextResolve(specifier, context)
  }
})
