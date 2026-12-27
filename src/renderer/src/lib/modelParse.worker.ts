import * as THREE from 'three'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js'
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js'
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import type { ModelFormat } from '@shared/types'
import { serializeScene } from './modelSerialize'
import type { SerializedScene } from './modelBlueprint'

/**
 * The model parser, off the UI thread. Three.js loaders parse synchronously for
 * most formats, and a large STL or GLB is enough of a stall to make the next
 * keystroke wait behind the parse. This worker owns the loaders, parses the
 * bytes it is sent, and returns a transferable blueprint; the renderer only
 * wraps the arrays in three.js objects.
 *
 * ThreeMFLoader expects a DOM for its XML, and loads textures through an Image
 * element — neither exists in a worker. A small XML shim below covers the
 * subset the 3MF loader uses, and TextureLoader is taught to decode a bitmap
 * with createImageBitmap instead of an HTMLImageElement. GLTF's own loader uses
 * ImageBitmapLoader and works as it is.
 */

// --- A small XML DOM for the 3MF loader -------------------------------------

interface XmlAttr {
  name: string
  localName: string
  namespaceURI: string | null
  value: string
  specified: boolean
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase()
    if (lower === 'amp') return '&'
    if (lower === 'lt') return '<'
    if (lower === 'gt') return '>'
    if (lower === 'quot') return '"'
    if (lower === 'apos') return "'"
    if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16))
    if (lower.startsWith('#')) return String.fromCodePoint(parseInt(lower.slice(1), 10))
    return match
  })
}

class XmlElement {
  readonly nodeType = 1
  nodeName: string
  localName: string
  namespaceURI: string | null
  attributes: XmlAttr[]
  children: XmlElement[] = []
  parentElement: XmlElement | null
  text = ''

  constructor(
    name: string,
    attributes: XmlAttr[],
    parent: XmlElement | null,
    namespaces: Map<string, string>
  ) {
    this.nodeName = name
    this.attributes = attributes
    this.parentElement = parent

    const colon = name.indexOf(':')
    this.localName = colon >= 0 ? name.slice(colon + 1) : name
    if (colon >= 0) {
      this.namespaceURI = namespaces.get(name.slice(0, colon)) ?? null
    } else {
      this.namespaceURI = namespaces.get('') ?? null
    }
  }

  get textContent(): string {
    let value = decodeEntities(this.text)
    for (const child of this.children) value += child.textContent
    return value
  }

  get childNodes(): XmlElement[] {
    return this.children
  }

  getAttribute(name: string): string | null {
    const found = this.attributes.find((attribute) => attribute.name === name)
    return found ? found.value : null
  }

  getAttributeNS(namespace: string | null, localName: string): string | null {
    const found = this.attributes.find(
      (attribute) => attribute.localName === localName && attribute.namespaceURI === namespace
    )
    return found ? found.value : null
  }

  private descendants(): XmlElement[] {
    const result: XmlElement[] = []
    const visit = (element: XmlElement): void => {
      for (const child of element.children) {
        result.push(child)
        visit(child)
      }
    }
    visit(this)
    return result
  }

  querySelectorAll(selector: string): XmlElement[] {
    const tokens = selector.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return []
    return this.descendants().filter((element) => matchesSelector(element, tokens))
  }

  querySelector(selector: string): XmlElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  getElementsByTagNameNS(namespace: string | null, localName: string): XmlElement[] {
    return this.descendants().filter(
      (element) => element.localName === localName && element.namespaceURI === namespace
    )
  }
}

function tagMatches(element: XmlElement, token: string): boolean {
  if (token === '*') return true
  return element.nodeName === token || element.localName === token
}

function matchesSelector(element: XmlElement, tokens: string[]): boolean {
  if (!tagMatches(element, tokens[tokens.length - 1]!)) return false
  let tokenIndex = tokens.length - 2
  let ancestor = element.parentElement
  while (tokenIndex >= 0 && ancestor) {
    if (tagMatches(ancestor, tokens[tokenIndex]!)) tokenIndex -= 1
    ancestor = ancestor.parentElement
  }
  return tokenIndex < 0
}

class XmlDocument {
  documentElement: XmlElement

  constructor(documentElement: XmlElement) {
    this.documentElement = documentElement
  }

  querySelectorAll(selector: string): XmlElement[] {
    const tokens = selector.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) return []
    const all: XmlElement[] = []
    const visit = (element: XmlElement): void => {
      if (matchesSelector(element, tokens)) all.push(element)
      for (const child of element.children) visit(child)
    }
    visit(this.documentElement)
    return all
  }

  querySelector(selector: string): XmlElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function parseXml(source: string): XmlDocument {
  const text = source.replace(/^\uFEFF/, '')
  const length = text.length
  let cursor = 0

  const stack: { element: XmlElement; namespaces: Map<string, string> }[] = []
  let root: XmlElement | null = null

  const skipTo = (terminator: string): void => {
    const end = text.indexOf(terminator, cursor)
    cursor = end >= 0 ? end + terminator.length : length
  }

  while (cursor < length) {
    const open = text.indexOf('<', cursor)
    if (open < 0) break
    if (open > cursor) {
      const chunk = text.slice(cursor, open)
      const current = stack[stack.length - 1]
      if (current) current.element.text += chunk
    }
    cursor = open

    if (text.startsWith('<!--', cursor)) {
      cursor += 4
      skipTo('-->')
      continue
    }
    if (text.startsWith('<?', cursor)) {
      cursor += 2
      skipTo('?>')
      continue
    }
    if (text.startsWith('<![CDATA[', cursor)) {
      cursor += 9
      const end = text.indexOf(']]>', cursor)
      const chunk = end >= 0 ? text.slice(cursor, end) : text.slice(cursor)
      const current = stack[stack.length - 1]
      if (current) current.element.text += chunk
      cursor = end >= 0 ? end + 3 : length
      continue
    }
    if (text.startsWith('<!', cursor)) {
      cursor += 2
      // DOCTYPE may carry an internal subset; skip to the matching '>'.
      let depth = 0
      while (cursor < length) {
        const char = text[cursor]
        cursor += 1
        if (char === '[') depth += 1
        else if (char === ']') depth = Math.max(0, depth - 1)
        else if (char === '>' && depth === 0) break
      }
      continue
    }

    if (text[cursor + 1] === '/') {
      cursor += 2
      const end = text.indexOf('>', cursor)
      const closingName = text.slice(cursor, end >= 0 ? end : length).trim()
      cursor = end >= 0 ? end + 1 : length
      const popped = stack.pop()
      if (popped && popped.element.nodeName !== closingName) {
        // Malformed nesting: keep the tree we have rather than throwing away
        // the rest of the document.
        stack.push(popped)
      }
      continue
    }

    cursor += 1
    const nameStart = cursor
    while (cursor < length && !/[\s/>]/.test(text[cursor]!)) cursor += 1
    const name = text.slice(nameStart, cursor)
    const rawAttributes: { name: string; value: string }[] = []

    let selfClosing = false
    while (cursor < length) {
      while (cursor < length && /\s/.test(text[cursor]!)) cursor += 1
      if (cursor >= length) break
      if (text[cursor] === '/') {
        selfClosing = true
        cursor += 1
        continue
      }
      if (text[cursor] === '>') {
        cursor += 1
        break
      }
      const attrStart = cursor
      while (cursor < length && !/[\s=/>]/.test(text[cursor]!)) cursor += 1
      const attrName = text.slice(attrStart, cursor)
      while (cursor < length && /\s/.test(text[cursor]!)) cursor += 1
      let attrValue = ''
      if (text[cursor] === '=') {
        cursor += 1
        while (cursor < length && /\s/.test(text[cursor]!)) cursor += 1
        const quote = text[cursor]
        if (quote === '"' || quote === "'") {
          cursor += 1
          const end = text.indexOf(quote, cursor)
          attrValue = end >= 0 ? text.slice(cursor, end) : text.slice(cursor)
          cursor = end >= 0 ? end + 1 : length
        } else {
          const start = cursor
          while (cursor < length && !/[\s/>]/.test(text[cursor]!)) cursor += 1
          attrValue = text.slice(start, cursor)
        }
      }
      if (attrName) rawAttributes.push({ name: attrName, value: decodeEntities(attrValue) })
    }

    const parent = stack[stack.length - 1]
    const namespaces = new Map(parent ? parent.namespaces : [])
    for (const attribute of rawAttributes) {
      if (attribute.name === 'xmlns') namespaces.set('', attribute.value)
      else if (attribute.name.startsWith('xmlns:')) {
        namespaces.set(attribute.name.slice(6), attribute.value)
      }
    }
    const attributes: XmlAttr[] = rawAttributes.map((attribute) => {
      const colon = attribute.name.indexOf(':')
      const prefix = colon >= 0 ? attribute.name.slice(0, colon) : ''
      const localName = colon >= 0 ? attribute.name.slice(colon + 1) : attribute.name
      const namespaceURI =
        prefix && prefix !== 'xmlns' ? (namespaces.get(prefix) ?? null) : null
      return {
        name: attribute.name,
        localName,
        namespaceURI,
        value: attribute.value,
        specified: true
      }
    })

    const element = new XmlElement(name, attributes, parent?.element ?? null, namespaces)
    if (parent) parent.element.children.push(element)
    else if (!root) root = element

    if (!selfClosing) stack.push({ element, namespaces })
  }

  if (!root) throw new Error('The document is not valid XML')
  return new XmlDocument(root)
}

class XmlDomParser {
  parseFromString(source: string): XmlDocument {
    return parseXml(source)
  }
}

;(globalThis as unknown as { DOMParser: unknown }).DOMParser = XmlDomParser

// --- Texture loading in a worker --------------------------------------------

const pendingTextures = new Set<Promise<void>>()

const textureLoader = THREE.TextureLoader.prototype as unknown as {
  load: (
    url: string,
    onLoad?: (texture: THREE.Texture) => void,
    onProgress?: unknown,
    onError?: (error: unknown) => void
  ) => THREE.Texture
}
textureLoader.load = function (url, onLoad, _onProgress, onError) {
  const texture = new THREE.Texture()
  const task = (async () => {
    try {
      const response = await fetch(url)
      const blob = await response.blob()
      const bitmap = await createImageBitmap(blob)
      texture.image = bitmap
      texture.needsUpdate = true
      onLoad?.(texture)
    } catch (error) {
      onError?.(error)
    }
  })()
  pendingTextures.add(task)
  void task.finally(() => pendingTextures.delete(task))
  return texture
}

// --- Parsing -----------------------------------------------------------------

const DEFAULT_MODEL_COLOR = 0xa7b2bd

function meshOf(geometry: THREE.BufferGeometry): THREE.Object3D {
  if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
  const material = new THREE.MeshStandardMaterial({
    color: DEFAULT_MODEL_COLOR,
    metalness: 0.1,
    roughness: 0.62
  })
  return new THREE.Mesh(geometry, material)
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer
  }
  return bytes.slice().buffer
}

async function parseFormat(format: ModelFormat, buffer: ArrayBuffer, bytes: Uint8Array): Promise<THREE.Object3D> {
  switch (format) {
    case 'stl':
      return meshOf(new STLLoader().parse(buffer))
    case 'ply':
      return meshOf(new PLYLoader().parse(buffer))
    case 'obj':
      return new OBJLoader().parse(new TextDecoder().decode(bytes))
    case 'gltf': {
      const gltf = await new GLTFLoader().parseAsync(buffer, '')
      return gltf.scene
    }
    case '3mf': {
      const group = new ThreeMFLoader().parse(buffer)
      await Promise.all([...pendingTextures])
      return group
    }
  }
}

interface WorkerRequest {
  id: number
  format: ModelFormat
  buffer: ArrayBuffer
  byteOffset: number
  byteLength: number
}

interface WorkerResponse {
  id: number
  ok: boolean
  scene?: SerializedScene
  error?: string
}

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null
  postMessage(message: WorkerResponse, transfer?: Transferable[]): void
}

const handle = async (request: WorkerRequest): Promise<void> => {
  try {
    const bytes = new Uint8Array(request.buffer, request.byteOffset, request.byteLength)
    const buffer = bufferOf(bytes)
    const object = await parseFormat(request.format, buffer, bytes)
    const scene = serializeScene(object)
    const transfer: Transferable[] = [...scene.buffers, ...scene.images]
    scope.postMessage({ id: request.id, ok: true, scene }, transfer)
  } catch (error) {
    scope.postMessage({
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : 'Could not parse the model'
    })
  }
}

let chain: Promise<void> = Promise.resolve()
scope.onmessage = (event) => {
  const request = event.data
  chain = chain.then(() => handle(request)).catch(() => {})
}
