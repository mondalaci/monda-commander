import type * as MonacoApi from 'monaco-editor'
import type { HighlighterCore, LanguageRegistration } from 'shiki/core'
import type { StateStack } from 'shiki/textmate'
import { SHIKI_LANGUAGES } from '@renderer/lib/shikiLanguages'

/**
 * Shiki is the viewer's highlighter. Monaco's own tokenizers are a hand-written
 * approximation of the languages it ships (`vs/languages/definitions` — 81 of
 * them, no TOML, no Makefile, no Nix, no Vue); Shiki runs the TextMate grammars
 * VS Code itself uses, over ~200 languages, as a `languages.setTokensProvider`
 * just like Monarch does. This module is the bridge, and the only place in the
 * app that knows Shiki exists.
 *
 * Three decisions are worth knowing about, because each one is a place where the
 * obvious approach is not the one taken:
 *
 * **The JavaScript regex engine, not Oniguruma.** TextMate grammars are written
 * for Oniguruma, which Shiki can run as WebAssembly — but compiling wasm needs
 * `wasm-unsafe-eval` in the renderer CSP (`script-src 'self'`, `src/renderer/
 * index.html`), and this app does not hand that out. Shiki's JavaScript engine
 * transpiles the same grammars to native `RegExp` at load instead: no wasm, no
 * CSP change, and every built-in grammar is supported on it.
 *
 * **VS Code's own dark theme (`dark-plus`), inherited over `vs-dark`.** The
 * theme is derived from Shiki's with `textmateThemeToMonacoTheme` (the mapping
 * `@shikijs/monaco` uses) and then given `inherit: true`, so Monaco's built-in
 * themes still answer for the languages Shiki has no grammar for — the sixteen
 * esoteric ones (`cameligo`, `postiats`, `qsharp`, `st` …). Those keep the
 * `vs-dark` colours the app has always had, and the two palettes are the same
 * VS Code dark family, so a folder mixing them does not read as two editors.
 * `dark-plus` also *is* what `vs-dark` approximates, so nothing about the look
 * moves.
 *
 * **One grammar at a time, on demand.** `SHIKI_LANGUAGES` holds a dynamic import
 * per language (the bundler emits a chunk each), and nothing is fetched until a
 * file of that language is opened or a document writes a fence in it. A whole
 * language — its embedded grammars included — comes from one import.
 *
 * The provider itself is the translation `@shikijs/monaco`'s `shikiToMonaco` does
 * (Shiki tokenizes a line against a rule stack and hands back a *colour index*,
 * which Monaco cannot take, so each token is mapped back to the theme scope that
 * carries that colour and font style). It is written out here rather than called
 * from that package because the package registers a provider for *every* loaded
 * language on every call and patches `monaco.editor.create`/`setTheme` to do it —
 * fine for a page that installs Shiki once, wrong for one that loads grammars as
 * files arrive, and it cannot carry the Monaco/Shiki id mismatch above either.
 */

/** The editor theme: derived from Shiki's `dark-plus`, see the module comment. */
export const SHIKI_THEME_ID = 'mc-shiki'

const SHIKI_THEME = 'dark-plus'

/**
 * Shiki's own defaults for a line it will not tokenize: past 20k characters, or
 * 500ms on one line, the line comes back uncoloured rather than freezing the
 * editor. A minified bundle is one such line; an ordinary source file never is.
 */
const TOKENIZE_MAX_LINE_LENGTH = 20_000
const TOKENIZE_TIME_LIMIT_MS = 500

/**
 * The font-style bits of `FontStyle` in `@shikijs/vscode-textmate`, spelled out
 * because its declaration is a `const enum` and this build (`isolatedModules`)
 * cannot import one.
 */
const STYLE_ITALIC = 1
const STYLE_BOLD = 2
const STYLE_UNDERLINE = 4
const STYLE_STRIKETHROUGH = 8

/**
 * Names that are neither a Shiki file id nor a language id. Shiki's build gives a
 * module to nearly every name its grammars answer to (`js`, `py`, `yml`, `sh`…),
 * so those need nothing here; these are the handful it does not.
 */
const SHIKI_KEY_BY_NAME: Record<string, string> = {
  env: 'dotenv',
  ex: 'elixir',
  exs: 'elixir',
  pl: 'perl',
  'c++': 'cpp',
  'c#': 'csharp',
  'f#': 'fsharp'
}

/**
 * Monaco language ids that Shiki spells differently. Everything else Shiki names
 * as Monaco does — or gives a file of Monaco's spelling, which comes to the same
 * thing when the grammar is loaded by name. A Monaco id with no Shiki grammar
 * (`cameligo`, `qsharp`, `redis`, `st` …) is not here: nothing loads, and
 * Monaco's own tokenizer keeps the file coloured.
 */
const SHIKI_KEY_BY_LANGUAGE: Record<string, string> = {
  msdax: 'dax',
  sol: 'solidity',
  mysql: 'sql',
  pgsql: 'sql',
  redshift: 'sql',
  restructuredtext: 'rst',
  systemverilog: 'system-verilog'
}

/**
 * The formats worth registering that Monaco has never heard of — the ones a file
 * manager actually meets. Each id is the language's canonical Shiki id (the id
 * its grammar registers under, not the alias file's name: `make`, not
 * `makefile`), because the provider is installed under the Monaco id and Monaco
 * refuses a provider for an id it has not registered.
 *
 * `toml` leads the list because it was the first one noticed missing; the rest
 * are the same kind of gap. Anything not here and not in Monaco's own set is
 * simply not claimed by a name — the file opens as plaintext, as it always was.
 */
const SHIKI_ONLY_LANGUAGES: ReadonlyArray<{
  id: string
  extensions?: string[]
  filenames?: string[]
}> = [
  {
    id: 'toml',
    extensions: ['.toml'],
    // The TOML files written without the extension.
    filenames: ['Cargo.lock', 'Pipfile', 'poetry.lock', 'pdm.lock', 'uv.lock', 'Gopkg.lock']
  },
  { id: 'make', extensions: ['.mk', '.mak'], filenames: ['Makefile', 'makefile', 'GNUmakefile', 'BSDmakefile'] },
  { id: 'cmake', extensions: ['.cmake'], filenames: ['CMakeLists.txt'] },
  { id: 'nix', extensions: ['.nix'] },
  { id: 'just', extensions: ['.just'], filenames: ['justfile', 'Justfile'] },
  { id: 'dotenv', filenames: ['.env'] },
  { id: 'nginx', filenames: ['nginx.conf'] },
  { id: 'apache', filenames: ['.htaccess', 'apache2.conf', 'httpd.conf'] },
  { id: 'vue', extensions: ['.vue'] },
  { id: 'svelte', extensions: ['.svelte'] },
  { id: 'astro', extensions: ['.astro'] },
  { id: 'haskell', extensions: ['.hs', '.lhs'] },
  { id: 'erlang', extensions: ['.erl', '.hrl'] },
  { id: 'zig', extensions: ['.zig'] },
  { id: 'nim', extensions: ['.nim', '.nims'] },
  { id: 'crystal', extensions: ['.cr'] },
  { id: 'elm', extensions: ['.elm'] },
  { id: 'groovy', extensions: ['.groovy', '.gradle'], filenames: ['Jenkinsfile'] },
  { id: 'viml', extensions: ['.vim'], filenames: ['.vimrc', 'vimrc', 'gvimrc', '.gvimrc'] },
  { id: 'jinja', extensions: ['.j2', '.jinja', '.jinja2'] },
  { id: 'prisma', extensions: ['.prisma'] },
  { id: 'gdscript', extensions: ['.gd'] },
  { id: 'mermaid', extensions: ['.mmd', '.mermaid'] }
]

/** A grammar module's shape: the grammars it needs, and itself last. */
type Grammars = { default: LanguageRegistration[] }
type Loader = () => Promise<Grammars>

/**
 * The initialized highlighter and the maps a provider needs. Created once, on
 * the first viewer, and shared by every language loaded afterwards.
 */
interface Shiki {
  readonly highlighter: HighlighterCore
  /** A token's colour index, as the theme spells it — `rrggbb`. */
  readonly colors: readonly string[]
  /** `rrggbb|italic bold` → the theme rule's scope, which is how Monaco is fed. */
  readonly scopes: ReadonlyMap<string, string>
  readonly monacoTheme: MonacoApi.editor.IStandaloneThemeData
  /**
   * Shiki's token metadata readers and its initial rule stack. Carried here
   * because Shiki itself is imported dynamically (see `loadShiki`), and a
   * provider cannot reach back to a module-level binding that may not be set yet.
   */
  readonly textmate: typeof import('shiki/textmate')
}

/** The stack Shiki hands from line to line, wrapped so Monaco can hold it. */
class ShikiState implements MonacoApi.languages.IState {
  readonly #stack: StateStack

  constructor(stack: StateStack) {
    this.#stack = stack
  }

  get stack(): StateStack {
    return this.#stack
  }

  clone(): ShikiState {
    return new ShikiState(this.#stack)
  }

  /**
   * Identity, not equality: Shiki caches and reuses a stack for an unchanged
   * tokenizer state, so the same line twice comes back with the same object.
   * Monaco keeps the previous state when this answers true, which is what stops
   * a long file from allocating a state per line.
   */
  equals(other: MonacoApi.languages.IState): boolean {
    return other instanceof ShikiState && other.stack === this.#stack
  }
}

/** `#RRGGBB`/`#RGB` (or without the hash) as `rrggbb`, as the theme rules carry it. */
function normalizeColor(color: string | undefined): string | undefined {
  if (color === undefined || color === '') return undefined
  const bare = (color.charCodeAt(0) === 35 ? color.slice(1) : color).toLowerCase()
  if (bare.length === 3 || bare.length === 4) {
    return bare
      .split('')
      .map((piece) => piece + piece)
      .join('')
  }
  return bare
}

/** Shiki's font-style bits as the string the theme rules spell them with. */
function styleOf(bits: number): string {
  const styles: string[] = []
  if (bits & STYLE_ITALIC) styles.push('italic')
  if (bits & STYLE_BOLD) styles.push('bold')
  if (bits & STYLE_UNDERLINE) styles.push('underline')
  if (bits & STYLE_STRIKETHROUGH) styles.push('strikethrough')
  return styles.join(' ')
}

let pending: Promise<Shiki> | null = null

/**
 * Bring up Shiki: the engine, the theme and the maps above. The highlighter
 * starts with no languages — every one is loaded when a file asks for it.
 *
 * Shiki itself is imported *here* rather than at the top of the module: this
 * module is reached statically (the viewer's Monaco bridge and the document
 * renderer both import it), while Shiki's core is a few hundred KB the panes
 * never need. Dynamic imports keep it in its own chunk, fetched when the first
 * viewer opens — the same bargain `loadMonaco` makes with Monaco.
 */
function loadShiki(): Promise<Shiki> {
  if (pending !== null) return pending

  const started = (async (): Promise<Shiki> => {
    const [
      { createHighlighterCore },
      { createJavaScriptRegexEngine },
      textmate,
      { textmateThemeToMonacoTheme },
      { default: darkPlus }
    ] = await Promise.all([
      import('shiki/core'),
      import('shiki/engine/javascript'),
      import('shiki/textmate'),
      import('@shikijs/monaco'),
      import('@shikijs/themes/dark-plus')
    ])

    const highlighter = await createHighlighterCore({
      themes: [darkPlus],
      langs: [],
      engine: createJavaScriptRegexEngine()
    })

    // `setTheme` is marked internal in Shiki's types, but it is the only way to
    // read the resolved colour map, and `@shikijs/monaco` reads it the same way.
    // The theme never changes again, so this runs once.
    const { colorMap } = highlighter.setTheme(SHIKI_THEME)

    // `inherit` is the one change to the derived theme: without it Monaco drops
    // `vs-dark` for good, and a language Shiki has no grammar for goes grey. The
    // cast is the package typing the theme against `monaco-editor-core`, whose
    // `IStandaloneThemeData` is a different type identity from the editor's.
    const derived = textmateThemeToMonacoTheme(
      highlighter.getTheme(SHIKI_THEME)
    ) as unknown as MonacoApi.editor.IStandaloneThemeData
    const monacoTheme: MonacoApi.editor.IStandaloneThemeData = { ...derived, inherit: true }

    // The reverse of the theme: a colour and a font style, back to the scope
    // that carries it. The first rule to claim a pair keeps it, which is why a
    // token can come back as `markup.deleted` when what it really is, is a
    // string — the two share a colour in Dark+, and the colour is all Monaco is
    // being given.
    const scopes = new Map<string, string>()
    for (const rule of monacoTheme.rules) {
      const color = normalizeColor(rule.foreground)
      if (color === undefined) continue
      const key = `${color}|${rule.fontStyle ?? ''}`
      if (!scopes.has(key)) scopes.set(key, rule.token)
    }

    return { highlighter, colors: colorMap, scopes, monacoTheme, textmate }
  })()

  pending = started.catch((error: unknown) => {
    // A failed start is not remembered: a later viewer may try again.
    pending = null
    throw error
  })

  return pending
}

/**
 * The editor theme Shiki never got to define — `vs-dark` itself. Registered
 * before the first await in `installShiki`, so an editor is never asked for a
 * theme id that does not exist; the real theme replaces it a moment later.
 */
const FALLBACK_THEME: MonacoApi.editor.IStandaloneThemeData = {
  base: 'vs-dark',
  inherit: true,
  rules: [],
  colors: {}
}

let installing: Promise<void> | null = null

/**
 * Register Shiki with Monaco: the theme, and the languages Monaco does not have.
 * Called from `loadMonaco`, once, before the first editor is created — a Monaco
 * theme has to exist before an editor asks for it by name.
 */
export function installShiki(monaco: typeof MonacoApi): Promise<void> {
  if (installing !== null) return installing

  const started = (async (): Promise<void> => {
    for (const language of SHIKI_ONLY_LANGUAGES) {
      monaco.languages.register({
        id: language.id,
        extensions: language.extensions,
        filenames: language.filenames,
        aliases: [language.id]
      })
    }
    // Before the first await, so the id above is always defined.
    monaco.editor.defineTheme(SHIKI_THEME_ID, FALLBACK_THEME)
    const shiki = await loadShiki()
    monaco.editor.defineTheme(SHIKI_THEME_ID, shiki.monacoTheme)
  })()

  installing = started.catch((error: unknown) => {
    installing = null
    throw error
  })

  return installing
}

const grammars = new Map<string, Promise<{ grammar: ReturnType<HighlighterCore['getLanguage']>; name: string }>>()

/**
 * Load one language — by the *file's* name, which is what `SHIKI_LANGUAGES` is
 * keyed by — and hand back the grammar it registered. The id Shiki registers it
 * under is the last grammar in the module: the module carries the languages it
 * embeds first and itself last (`js` registers `javascript`, `dockerfile`
 * registers `docker`).
 *
 * Memoized by the name asked for, so `mysql`, `pgsql` and `redshift` share the
 * one `sql` grammar and pay for its import once.
 */
function loadGrammar(shiki: Shiki, key: string, loader: Loader): Promise<{
  grammar: ReturnType<HighlighterCore['getLanguage']>
  name: string
}> {
  const cached = grammars.get(key)
  if (cached !== undefined) return cached

  const started = (async () => {
    const module = await loader()
    const registrations = module.default
    await shiki.highlighter.loadLanguage(registrations)
    const name = registrations[registrations.length - 1]?.name ?? key
    return { grammar: shiki.highlighter.getLanguage(name), name }
  })()

  grammars.set(key, started)
  started.catch(() => grammars.delete(key))
  return started
}

/** The provider that hands Monaco one line at a time, in Shiki's colours. */
function createProvider(
  shiki: Shiki,
  grammar: ReturnType<HighlighterCore['getLanguage']>
): MonacoApi.languages.TokensProvider {
  return {
    getInitialState(): MonacoApi.languages.IState {
      return new ShikiState(shiki.textmate.INITIAL)
    },

    tokenize(line: string, state: MonacoApi.languages.IState): MonacoApi.languages.ILineTokens {
      const { EncodedTokenMetadata } = shiki.textmate
      const stack = state instanceof ShikiState ? state.stack : shiki.textmate.INITIAL
      if (line.length >= TOKENIZE_MAX_LINE_LENGTH) {
        return { tokens: [{ startIndex: 0, scopes: '' }], endState: state }
      }

      const result = grammar.tokenizeLine2(line, stack, TOKENIZE_TIME_LIMIT_MS)
      const tokens: MonacoApi.languages.IToken[] = []
      for (let index = 0; index < result.tokens.length; index += 2) {
        const metadata = result.tokens[index + 1] ?? 0
        const color = normalizeColor(shiki.colors[EncodedTokenMetadata.getForeground(metadata)])
        const style = styleOf(EncodedTokenMetadata.getFontStyle(metadata))
        const scope = color === undefined ? undefined : shiki.scopes.get(`${color}|${style}`)
        tokens.push({ startIndex: result.tokens[index] ?? 0, scopes: scope ?? '' })
      }

      return { tokens, endState: new ShikiState(result.ruleStack) }
    }
  }
}

const highlighted = new Set<string>()

/**
 * Give a Monaco language Shiki's colours. Safe to call on every open: a language
 * is loaded once, and one Shiki has no grammar for (or whose import fails) is
 * left to Monaco's own tokenizer rather than losing its colours.
 */
export async function highlightLanguage(monaco: typeof MonacoApi, languageId: string): Promise<void> {
  if (highlighted.has(languageId)) return

  const key = SHIKI_KEY_BY_LANGUAGE[languageId] ?? languageId
  const loader: Loader | undefined = SHIKI_LANGUAGES[key]
  if (loader === undefined) return

  highlighted.add(languageId)
  try {
    const shiki = await loadShiki()
    const { grammar } = await loadGrammar(shiki, key, loader)
    monaco.languages.setTokensProvider(languageId, createProvider(shiki, grammar))
  } catch {
    // A grammar that will not load is not a broken file: the id is released so
    // a later open can try again, and Monaco's tokenizer colours it meanwhile.
    highlighted.delete(languageId)
  }
}

/**
 * The body of a fenced code block as coloured HTML, for the document viewer.
 * Written as Shiki writes a document — inline colours, no wrapper `<pre>`, so
 * the block keeps the card the markdown styles already give it — and null when
 * the fence names something Shiki does not have, which leaves the block plain.
 */
export async function highlightCode(code: string, fence: string): Promise<string | null> {
  const name = fence.trim().toLowerCase()
  if (name === '') return null

  const key = SHIKI_KEY_BY_NAME[name] ?? name
  const loader: Loader | undefined = SHIKI_LANGUAGES[key]
  if (loader === undefined) return null

  try {
    const shiki = await loadShiki()
    const { name: language } = await loadGrammar(shiki, key, loader)
    return shiki.highlighter.codeToHtml(code, {
      lang: language,
      theme: SHIKI_THEME,
      structure: 'inline'
    })
  } catch {
    return null
  }
}
